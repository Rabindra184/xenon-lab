//! Device cleanup after a lease (docs/adr/0013): remove the apps a session installed, clear app
//! data, go back to the home screen and drop port forwards, so the next session finds the device
//! as the farm left it.
//!
//! The "baseline" is the set of third-party apps on a device when this Node first granted it,
//! refreshed after every successful cleanup and kept beside the Node state, so a restart does not
//! forget it. Apps outside the baseline were installed during a session.
//!
//! A few settings sessions commonly change are read at each grant and put back at cleanup
//! (CFG-020), also kept beside the Node state until that cleanup: on Android animation scales,
//! rotation, screen timeout, keyboards, ...; on iOS the accessibility switches lockdown exposes.
//!
//! On iOS, data is cleared only for development-signed apps, whose container the phone opens to
//! the Mac, and only after the input runner has stopped the app (`ios_device.rs`). Everything else
//! an iPhone keeps is listed in ADR-0013.

use crate::device_config::{self, Orientation, Shown, CLOCK_TOLERANCE_S, SETTINGS_APP};
use crate::ios::InputRunner;
use crate::ios_device::{IosDevice, Usb, LANGUAGE, LANGUAGE_SETTLE};
use crate::ios_location::{IosLocations, LocationSim};
use crate::reinstall::{BuildSource, Fetched, Installed};
use crate::scrcpy::Cleared;
use crate::screen_lock::{self, Removed, ScreenLocks};
use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::process::Command as Process;
use tokio::time::timeout;
use tracing::{info, warn};
use xenon_proto::{Command, CommandResult, Platform};

/// One adb or libimobiledevice call.
const STEP_TIMEOUT: Duration = Duration::from_secs(30);
/// Before listing an iPhone's apps again after a listing that hung (`list_ios_apps`); with
/// both tries the first listing of a cleanup takes at most 65 s. The listing that verifies
/// the uninstalls gets one try (30 s), so the round stays well inside the Hub's 180 s.
const IOS_LIST_RETRY_PAUSE: Duration = Duration::from_secs(5);
/// Uninstalling a large app takes a while, on iOS especially.
const UNINSTALL_TIMEOUT: Duration = Duration::from_secs(60);
/// Recording a baseline at a grant is best effort; it never holds anything up for long.
const BASELINE_TIMEOUT: Duration = Duration::from_secs(10);
/// A grant boots a shut-down simulator to record its settings: a cold boot measured 9–34 s
/// (docs/adr/0039).
pub const SIMULATOR_GRANT_BOOT_TIMEOUT: Duration = Duration::from_secs(60);
/// A simulator's first baseline: that boot, then up to 60 s until its user apps are listed
/// (`simulator::user_apps_booting`), then the listing.
pub(crate) const SIMULATOR_BASELINE_TIMEOUT: Duration = Duration::from_secs(130);
/// Reading a booted simulator's appearance and locale: a handful of simctl calls.
pub(crate) const SIMULATOR_SETTINGS_TIMEOUT: Duration = Duration::from_secs(20);
/// An input runner cleanup starts itself is usually ready in 5–10 s; past this the phone is
/// locked or the runner's profile has expired.
const RUNNER_START_TIMEOUT: Duration = Duration::from_secs(75);
/// How long the data containers of stopped iOS apps must stay empty before they count as cleared.
/// iOS writes an app's preferences back after it stops: 1–5 s later on an iPhone 17 Pro Max
/// (iOS 27.2), and a wipe that returned before that left the next launch its old preferences.
const IOS_SETTLE: Duration = Duration::from_secs(8);
/// Data that keeps coming back for this long fails the cleanup.
const IOS_SETTLE_LIMIT: Duration = Duration::from_secs(45);
/// An uninstall that is followed by a reinstall gets less time than any other: the install
/// still has to fit into what is left of the cleanup.
const REINSTALL_UNINSTALL_TIMEOUT: Duration = Duration::from_secs(30);
/// What must be left of the cleanup's time before an iOS app is uninstalled to be reinstalled:
/// that uninstall, a minute for the install, and the steps after it. With less, the app keeps
/// its data.
const REINSTALL_MIN_BUDGET: Duration = Duration::from_secs(100);
/// Kept back from an install's time for the steps after it.
const REINSTALL_TAIL: Duration = Duration::from_secs(10);
/// Answer before the Hub gives up on the command, so it gets a definite `cleanup_timeout`.
const DEADLINE_MARGIN: Duration = Duration::from_secs(3);
/// How long asking whether the device is still attached may take; within `DEADLINE_MARGIN`.
const ATTACHED_TIMEOUT: Duration = Duration::from_secs(2);

/// Xenon's and Appium's own helpers: never removed or cleared.
const BUILTIN_KEEP_PREFIXES: &[&str] = &["dev.xenon.", "io.appium.", "com.facebook.WebDriverAgent"];

/// The remote end of a scrcpy forward. Cleanup keeps those the Node holds open (a viewer stream
/// needs no lease) and removes the rest, which nothing will reach again.
const SCRCPY_FORWARD: &str = "localabstract:scrcpy";

/// Is this package or bundle id one cleanup must leave alone?
pub fn is_kept(id: &str, extra: &[String]) -> bool {
    BUILTIN_KEEP_PREFIXES.iter().any(|p| id.starts_with(p))
        || id.ends_with(".xctrunner")
        || extra.iter().any(|k| match k.strip_suffix('*') {
            Some(prefix) => id.starts_with(prefix),
            None => k == id,
        })
}

/// The package of the focused window in `dumpsys window`:
/// `mCurrentFocus=Window{63b5ce6 u0 com.android.settings/com.android.settings.Settings}`.
pub fn parse_focused_package(output: &str) -> Option<String> {
    let line = output.lines().find(|l| l.contains("mCurrentFocus="))?;
    let inside = line.split_once('{')?.1.split_once('}')?.0;
    let component = inside.split_whitespace().last()?;
    let package = component.split('/').next()?;
    let valid = !package.is_empty()
        && package.contains('.')
        && package
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_');
    valid.then(|| package.to_string())
}

/// Whether cleanup may stop the focused app: not a home screen, the system UI or the farm's own
/// helpers.
fn stoppable(package: &str) -> bool {
    !package.contains("launcher")
        && !package.starts_with("com.android.systemui")
        && !BUILTIN_KEEP_PREFIXES.iter().any(|p| package.starts_with(p))
}

/// `pm list packages` output: one `package:<name>` per line.
pub fn parse_pm_packages(output: &str) -> BTreeSet<String> {
    output
        .lines()
        .filter_map(|l| l.trim().strip_prefix("package:"))
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .collect()
}

/// Whether `pm list packages <SETTINGS_APP>` lists the app itself (the filter is a substring
/// match); an `Exception` or `Failure` in the output is the package manager failing, not absence.
fn settings_app_listed(output: &str) -> Result<bool, Failure> {
    if output.contains("Exception") || output.contains("Failure") {
        return Err(failed(format!(
            "pm list packages failed: {}",
            output.lines().next().unwrap_or_default()
        )));
    }
    Ok(parse_pm_packages(output).contains(SETTINGS_APP))
}

/// `adb forward --list` output (`<serial> <local> <remote>` per line): the forwards of one device.
pub fn parse_forwards(output: &str, serial: &str) -> Vec<(String, String)> {
    output
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let (s, local, remote) = (parts.next()?, parts.next()?, parts.next()?);
            (s == serial).then(|| (local.to_string(), remote.to_string()))
        })
        .collect()
}

/// `ideviceinstaller list` output. Newer versions print CSV (`id, "version", "name"`) under a
/// `CFBundleIdentifier, …` header; older ones `id - name version`.
pub fn parse_ios_apps(output: &str) -> BTreeSet<String> {
    output
        .lines()
        .map(str::trim)
        .filter(|l| {
            !l.is_empty() && !l.starts_with("CFBundleIdentifier") && !l.starts_with("Total")
        })
        .filter_map(|l| {
            let id = l.split([',', ' ']).next()?.trim();
            let looks_like_id = id.contains('.')
                && id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'));
            looks_like_id.then(|| id.to_string())
        })
        .collect()
}

/// What cleanup needs to know about an installed iOS app.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IosApp {
    /// CFBundleShortVersionString.
    pub version: Option<String>,
    /// CFBundleVersion.
    pub build_number: Option<String>,
    /// Entitlement `get-task-allow`: the only apps whose data container the phone opens to the
    /// Mac.
    pub dev_signed: bool,
    /// Signed by the App Store (TestFlight too). Never replaced by a library build.
    pub store_signed: bool,
}

/// What the App Store signs every app it delivers with.
const STORE_SIGNER: &str = "Apple iPhone OS Application Signing";

/// `ideviceinstaller list --xml` output, by bundle id.
pub fn parse_ios_app_info(output: &str) -> Result<BTreeMap<String, IosApp>, String> {
    let start = output
        .find("<?xml")
        .or_else(|| output.find("<plist"))
        .ok_or("no property list in the output")?;
    let end = output[start..]
        .rfind("</plist>")
        .map(|at| start + at + "</plist>".len())
        .ok_or("the property list is cut short")?;
    let list: plist::Value =
        plist::from_bytes(&output.as_bytes()[start..end]).map_err(|e| e.to_string())?;
    let apps = list.as_array().ok_or("not a list of apps")?;
    Ok(apps
        .iter()
        .filter_map(|app| {
            let app = app.as_dictionary()?;
            let text = |key: &str| {
                app.get(key)
                    .and_then(|v| v.as_string())
                    .filter(|t| !t.is_empty())
                    .map(String::from)
            };
            let debuggable = app
                .get("Entitlements")
                .and_then(|e| e.as_dictionary())
                .and_then(|e| e.get("get-task-allow"))
                .and_then(|v| v.as_boolean());
            let info = IosApp {
                version: text("CFBundleShortVersionString"),
                build_number: text("CFBundleVersion"),
                dev_signed: debuggable == Some(true),
                store_signed: text("SignerIdentity").as_deref() == Some(STORE_SIGNER),
            };
            Some((text("CFBundleIdentifier")?, info))
        })
        .collect())
}

/// Android settings put back at cleanup to what they were at the grant (CFG-020): ones a test or
/// a person at the dashboard changes, and that `settings put` applies at once. The locale, time
/// zone, clock, density and dark mode are recorded too, but `settings put` does not apply them:
/// see `ANDROID_STATE`. Wi-Fi, mobile data and airplane mode are recorded there too (docs/adr/0032).
/// Not covered: accounts.
pub const ANDROID_SETTINGS: &[(&str, &str)] = &[
    // Automatic time and zone: `device.configure` turns them off to set either (ADR-0024).
    ("global", "auto_time"),
    ("global", "auto_time_zone"),
    ("global", "animator_duration_scale"),
    ("global", "transition_animation_scale"),
    ("global", "window_animation_scale"),
    ("global", "stay_on_while_plugged_in"),
    ("global", "always_finish_activities"),
    ("system", "screen_off_timeout"),
    ("system", "accelerometer_rotation"),
    ("system", "user_rotation"),
    ("system", "font_scale"),
    ("system", "show_touches"),
    ("system", "pointer_location"),
    // Appium switches the keyboard to its own and back only when its session ends cleanly.
    ("secure", "default_input_method"),
    ("secure", "enabled_input_methods"),
];

/// Settings by `namespace/key`; `None` for one that is not set.
pub type Settings = BTreeMap<String, Option<String>>;

/// Android state that `device.configure` changes and `settings put` cannot put back, recorded
/// under these names beside `ANDROID_SETTINGS` (docs/adr/0024): name, and the shell that prints it.
pub const ANDROID_STATE: &[(&str, &str)] = &[
    (TIME_ZONE, "getprop persist.sys.timezone"),
    // A phone whose language was never changed has no persist.sys.locale: the build's default.
    (
        LOCALE,
        "l=$(getprop persist.sys.locale); [ -n \"$l\" ] || l=$(getprop ro.product.locale); echo $l",
    ),
    // The last line is the density in effect: the override, else the physical one.
    (DENSITY, "wm density | tail -n 1 | sed 's/.*: //'"),
    (NIGHT, "cmd uimode night | sed 's/Night mode: //'"),
    // Replaced by `CLOCK_OFFSET` as soon as it is read.
    ("clock/epoch", "date +%s"),
    // `device.network` turns them off for `Offline` (docs/adr/0032); `svc` puts them back. Wi-Fi
    // 2 is on with airplane mode, 3 off with it; anything else is unknown, empty, never compared.
    // Mobile data only with a SIM: without one `svc data` changes nothing and `mobile_data` stays
    // whatever it was, so it is unknown there (measured on a Samsung, Android 10).
    (
        RADIO_WIFI,
        "case $(settings get global wifi_on) in (1|2) echo on;; (0|3) echo off;; (*) echo;; esac",
    ),
    (
        RADIO_DATA,
        "case $(getprop gsm.sim.state) in (*READY*|*LOADED*) case $(settings get global mobile_data) in (1) echo on;; (0) echo off;; (*) echo;; esac;; (*) echo;; esac",
    ),
    // `device.network` switches it for `xenon:airplaneMode` (docs/adr/0032), through
    // `cmd connectivity airplane-mode`, which Android 11 (API 30) added. Below that it is not
    // recorded (empty, never compared), so cleanup never tries a command the device lacks.
    (
        RADIO_AIRPLANE,
        "s=$(getprop ro.build.version.sdk); if [ \"$s\" -ge 30 ] 2>/dev/null; then case $(settings get global airplane_mode_on) in (1) echo on;; (0) echo off;; (*) echo;; esac; else echo; fi",
    ),
    // The agent's VPN consent (ADR-0049): `allow` only while a session is shaped, `off` (default,
    // ignore, ...) otherwise; empty when the agent is not installed, so never compared. Put back
    // after airplane mode and the radios, though it does not depend on them.
    (
        APPOP_AGENT_VPN,
        "case \"$(appops get dev.xenon.agent ACTIVATE_VPN 2>&1)\" in (*'ACTIVATE_VPN: allow'*) echo allow;; (*ACTIVATE_VPN*|*'No operations'*) echo off;; (*) echo;; esac",
    ),
];
pub const APPOP_AGENT_VPN: &str = "appop/agent-vpn";
/// Airplane mode, put back before Wi-Fi and data: turning it off brings the radios back by
/// itself, and `svc` inside airplane mode would turn Wi-Fi on under it.
pub const RADIO_AIRPLANE: &str = "radio/airplane";
pub const RADIO_WIFI: &str = "radio/wifi";
pub const RADIO_DATA: &str = "radio/data";
/// Mobile data's setting alone, `on` or `off` (else empty), whatever the SIM says. `RADIO_DATA`
/// reads nothing while `gsm.sim.state` is neither ready nor loaded (`UNKNOWN`, `ABSENT`, empty:
/// `NOT_READY` already passes its pattern), which on a real phone can last many seconds after
/// airplane mode goes off while the modem registers again; the setting is what `svc data`
/// changes and what is put back.
pub const DATA_SETTING_READ: &str =
    "case $(settings get global mobile_data) in (1) echo on;; (0) echo off;; (*) echo;; esac";

/// Whether mobile data's recorded state may be judged by its setting alone: it was recorded,
/// it is what differs, airplane mode is verifiably off, and the SIM is not reporting yet (the
/// `RADIO_DATA` read is empty). A SIM that reports ready is judged as ever.
pub fn data_judged_by_setting(wanted: &Settings, now: &Settings) -> Option<String> {
    let known = |s: &Settings, name: &str| s.get(name).cloned().flatten().filter(|v| !v.is_empty());
    let then = known(wanted, RADIO_DATA)?;
    (known(now, RADIO_DATA).is_none() && known(now, RADIO_AIRPLANE).as_deref() == Some("off"))
        .then_some(then)
}
/// How long a radio may take to report the state `svc` put it in.
const RADIO_SETTLE: Duration = Duration::from_secs(10);
/// How long Wi-Fi takes to follow airplane mode once its setting has changed (within 1 s on an
/// API 33 emulator), before the radios are compared again.
const AIRPLANE_RADIO_SETTLE: Duration = Duration::from_secs(2);
pub const TIME_ZONE: &str = "prop/persist.sys.timezone";
pub const LOCALE: &str = "prop/persist.sys.locale";
pub const DENSITY: &str = "wm/density";
pub const NIGHT: &str = "uimode/night";
/// The device clock minus the Node's, in seconds.
pub const CLOCK_OFFSET: &str = "clock/offset";

/// One device-shell script that prints every setting in `ANDROID_SETTINGS` and `ANDROID_STATE`
/// as `@@name=value`.
pub fn settings_read_script() -> String {
    ANDROID_SETTINGS
        .iter()
        .map(|(ns, key)| format!("echo \"@@{ns}/{key}=$(settings get {ns} {key})\""))
        .chain(
            ANDROID_STATE
                .iter()
                .map(|(name, read)| format!("echo \"@@{name}=$({read})\"")),
        )
        .collect::<Vec<_>>()
        .join("; ")
}

/// The clock as an offset from the Node's (`now`, seconds), so it can be compared later.
pub fn clock_to_offset(settings: &mut Settings, now: i64) {
    let epoch = settings
        .remove("clock/epoch")
        .flatten()
        .and_then(|e| e.trim().parse::<i64>().ok());
    if let Some(epoch) = epoch {
        settings.insert(CLOCK_OFFSET.into(), Some((epoch - now).to_string()));
    }
}

/// Is this one of the plain `settings` names (`global/…`, `system/…`, `secure/…`)?
fn is_plain(name: &str) -> bool {
    ["global/", "system/", "secure/"]
        .iter()
        .any(|ns| name.starts_with(ns))
}

/// The recorded Android names whose value differs now. Clocks count as equal within
/// `CLOCK_TOLERANCE_S`; state that could not be read (`None`, empty) is not compared.
pub fn android_differences(wanted: &Settings, now: &Settings) -> Vec<String> {
    let mut names = settings_restore_script(wanted, now).1;
    for (name, value) in wanted {
        if is_plain(name) {
            continue;
        }
        let current = now.get(name).cloned().flatten();
        // The agent's consent is never put back to `allow` (ADR-0049): whatever was recorded,
        // it differs only while the agent holds one, even if the agent came after the grant.
        if name == APPOP_AGENT_VPN {
            if current.as_deref() == Some("allow") {
                names.push(name.clone());
            }
            continue;
        }
        let Some(value) = value.as_deref().filter(|v| !v.is_empty()) else {
            // Nothing recorded to put back. For the zone and locale, a value now means the
            // session set one: reported, so cleanup fails rather than hand the change on.
            if [TIME_ZONE, LOCALE].contains(&name.as_str())
                && current.as_deref().is_some_and(|c| !c.is_empty())
            {
                names.push(name.clone());
            }
            continue;
        };
        let differs = if name == CLOCK_OFFSET {
            match (
                value.parse::<i64>(),
                current.and_then(|c| c.parse::<i64>().ok()),
            ) {
                (Ok(w), Some(c)) => (w - c).abs() > CLOCK_TOLERANCE_S,
                _ => false,
            }
        } else {
            current.as_deref() != Some(value)
        };
        if differs {
            names.push(name.clone());
        }
    }
    names
}

/// The output of `settings_read_script`; `null` is how `settings get` says "not set".
pub fn parse_settings(output: &str) -> Settings {
    output
        .lines()
        .filter_map(|l| l.trim_end_matches('\r').strip_prefix("@@"))
        .filter_map(|l| l.split_once('='))
        .map(|(name, value)| {
            let value = (value != "null").then(|| value.to_string());
            (name.to_string(), value)
        })
        .collect()
}

/// Quoted for the device's shell, which `adb shell` hands the script to.
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// The script that puts back every setting of `wanted` that differs in `now`; empty if none do.
pub fn settings_restore_script(wanted: &Settings, now: &Settings) -> (String, Vec<String>) {
    let mut commands = Vec::new();
    let mut changed = Vec::new();
    for (name, value) in wanted {
        if !is_plain(name) || now.get(name) == Some(value) {
            continue;
        }
        let Some((ns, key)) = name.split_once('/') else {
            continue;
        };
        commands.push(match value {
            Some(v) => format!("settings put {ns} {key} {}", shell_quote(v)),
            None => format!("settings delete {ns} {key}"),
        });
        changed.push(name.clone());
    }
    (commands.join("; "), changed)
}

/// The settings of `wanted` that `now` does not have, with the value to write. iOS settings
/// are only ever written, never deleted: one that was not reported at the grant is left alone.
pub fn ios_settings_to_restore(wanted: &Settings, now: &Settings) -> Vec<(String, String)> {
    wanted
        .iter()
        .filter(|(name, value)| now.get(*name) != Some(*value))
        .filter_map(|(name, value)| Some((name.clone(), value.clone()?)))
        .collect()
}

/// What to do to a device's apps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    /// Installed during a session: removed with their data.
    pub uninstall: Vec<String>,
    /// Part of the baseline: kept, data wiped.
    pub clear: Vec<String>,
    /// Part of the baseline, kept, and their data stays too, because nothing can clear it: iOS
    /// apps that are not development-signed. Always empty on Android.
    pub left: Vec<String>,
}

/// `clearable` is the set of apps whose data can be cleared; `None` when all can (Android).
/// Kept ids are in none of the three lists, whatever their signing.
pub fn plan(
    baseline: Option<&BTreeSet<String>>,
    installed: &BTreeSet<String>,
    keep: &[String],
    clearable: Option<&BTreeSet<String>>,
) -> Plan {
    let candidates = installed.iter().filter(|id| !is_kept(id, keep));
    // Without a baseline nothing is known to be new, so nothing is uninstalled.
    let (uninstall, rest): (Vec<String>, Vec<String>) = candidates
        .cloned()
        .partition(|id| baseline.is_some_and(|b| !b.contains(id)));
    let (clear, left) = rest
        .into_iter()
        .partition(|id| clearable.is_none_or(|c| c.contains(id)));
    Plan {
        uninstall,
        clear,
        left,
    }
}

/// The iOS apps whose data can only be cleared by reinstalling them from the Hub's app library:
/// those staying with their data, except App Store installs (a library build must never replace
/// one), plus the development-signed ones when nothing can stop them for a wipe in place. Kept
/// ids are in neither list of the plan, so never here.
pub fn reinstall_candidates(
    plan: &Plan,
    info: &BTreeMap<String, IosApp>,
    can_wipe: bool,
) -> Vec<String> {
    let unwiped = plan.clear.iter().filter(|_| !can_wipe);
    plan.left
        .iter()
        .chain(unwiped)
        .filter(|id| info.get(*id).is_some_and(|app| !app.store_signed))
        .cloned()
        .collect()
}

/// An app cleanup uninstalled to reinstall it, until it is back: kept beside the Node state so
/// a cleanup that died in between is finished by the next one instead of losing the app.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct PendingApp {
    package_id: String,
    version: Option<String>,
    build_number: Option<String>,
}

/// What a cleanup knows about the command it carries out.
struct Round<'a> {
    command_id: &'a str,
    /// The Hub answers `app.reinstall_request` for this round.
    reinstall: bool,
    deadline: tokio::time::Instant,
}

/// What cleanup needs of an iOS input runner.
pub trait Runner: Send + Sync {
    fn home(&self) -> BoxFuture<'_, Result<()>>;
    /// Stop an app; returns once it is no longer running.
    fn terminate<'a>(&'a self, bundle_id: &'a str) -> BoxFuture<'a, Result<()>>;
    /// Rotate the screen. What the device shows afterwards, which an app that keeps its own
    /// orientation makes differ from the request.
    fn set_orientation(&self, to: Orientation) -> BoxFuture<'_, Result<Shown>>;
}

impl Runner for InputRunner {
    fn home(&self) -> BoxFuture<'_, Result<()>> {
        Box::pin(InputRunner::home(self))
    }

    fn terminate<'a>(&'a self, bundle_id: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(InputRunner::terminate(self, bundle_id))
    }

    fn set_orientation(&self, to: Orientation) -> BoxFuture<'_, Result<Shown>> {
        Box::pin(InputRunner::set_orientation(self, to))
    }
}

/// A runner started for one cleanup, and how to stop it again.
pub struct Started {
    pub runner: Arc<dyn Runner>,
    pub stop: BoxFuture<'static, ()>,
}

/// The input runner of the iOS device being cleaned: the one a stream already runs, or a way to
/// start one for this cleanup. Neither on Android, or when the Node has no runner configured.
#[derive(Default)]
pub struct Runners {
    running: Option<Arc<dyn Runner>>,
    start: Option<BoxFuture<'static, Result<Started>>>,
    stop: Option<BoxFuture<'static, ()>>,
    /// Why the start failed, kept so a later step does not mistake it for "none configured".
    start_error: Option<String>,
}

impl Runners {
    pub fn none() -> Runners {
        Runners::default()
    }

    pub fn new(
        running: Option<Arc<dyn Runner>>,
        start: Option<BoxFuture<'static, Result<Started>>>,
    ) -> Runners {
        Runners {
            running,
            start,
            stop: None,
            start_error: None,
        }
    }

    /// Is there a runner to stop apps with, running or startable?
    fn available(&self) -> bool {
        self.running.is_some() || self.start.is_some()
    }

    /// The runner, started if need be. `None`: the Node has none to start.
    async fn get_or_start(&mut self) -> Result<Option<Arc<dyn Runner>>, Failure> {
        self.try_get().await.map_err(failed)
    }

    /// As `get_or_start`, but a runner that cannot start is a message, not a failure: the
    /// steps that can do without it (home, orientation) skip with it. A start is tried once.
    async fn try_get(&mut self) -> Result<Option<Arc<dyn Runner>>, String> {
        if let Some(error) = &self.start_error {
            return Err(error.clone());
        }
        if self.running.is_none() {
            let Some(start) = self.start.take() else {
                return Ok(None);
            };
            let started = match timeout(RUNNER_START_TIMEOUT, start).await {
                Err(_) => Err(format!(
                    "the input runner did not start within {} s",
                    RUNNER_START_TIMEOUT.as_secs()
                )),
                Ok(Err(e)) => Err(format!("the input runner did not start: {e:#}")),
                Ok(Ok(started)) => Ok(started),
            };
            match started {
                Ok(started) => {
                    self.running = Some(started.runner);
                    self.stop = Some(started.stop);
                }
                Err(message) => {
                    self.start_error = Some(message.clone());
                    return Err(message);
                }
            }
        }
        Ok(self.running.clone())
    }

    /// Stop a runner this cleanup started; one a stream runs is left running.
    async fn finish(&mut self) {
        self.running = None;
        if let Some(stop) = self.stop.take() {
            stop.await;
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Step {
    pub step: &'static str,
    /// "done" or "skipped".
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

fn done(step: &'static str, detail: Option<String>) -> Step {
    Step {
        step,
        status: "done",
        detail,
    }
}

fn skipped(step: &'static str, detail: impl Into<String>) -> Step {
    Step {
        step,
        status: "skipped",
        detail: Some(detail.into()),
    }
}

#[derive(Debug, Default)]
struct Failure {
    code: &'static str,
    message: String,
    /// A tool that did not finish in its time: its output, if any, says nothing.
    timed_out: bool,
    /// What a tool that ran and failed printed; empty otherwise.
    output: String,
}

fn failed(message: impl Into<String>) -> Failure {
    Failure {
        code: "cleanup_failed",
        message: message.into(),
        ..Failure::default()
    }
}

#[derive(Debug, Default)]
struct Report {
    steps: Vec<Step>,
    uninstalled: Vec<String>,
    cleared: Vec<String>,
    /// iOS apps put back from the app library; they must be on the device at the end.
    reinstalled: Vec<String>,
}

/// Run a tool; stdout and stderr together, since adb reports some failures on stdout.
async fn tool(program: &str, args: &[&str], limit: Duration) -> Result<String, Failure> {
    let output = timeout(
        limit,
        Process::new(program)
            .args(args)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| Failure {
        timed_out: true,
        ..failed(format!("{program} {} timed out", args.join(" ")))
    })?
    .map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => Failure {
            code: "cleanup_tool_missing",
            message: format!("{program} is not installed"),
            ..Failure::default()
        },
        _ => failed(format!("running {program}: {e}")),
    })?;
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&output.stderr));
    if output.status.success() {
        Ok(text)
    } else {
        Err(Failure {
            output: text.trim().to_string(),
            ..failed(format!(
                "{program} {} failed: {}",
                args.join(" "),
                text.trim()
            ))
        })
    }
}

/// Whether `ideviceinstaller` refused a subcommand (`list`, `uninstall`) the way one before
/// 1.1.2 does, which knows only the flags: its own output is usage text. Never a timeout or any
/// other failure: falling back on those hid their cause behind the flag form's usage text.
/// Narrower than `apps::looks_like_usage`: an ordinary "ERROR: Unknown error" is not usage.
fn knows_only_flags(f: &Failure) -> bool {
    f.code == "cleanup_failed"
        && !f.timed_out
        && ["Usage", "unrecognized option", "invalid option"]
            .iter()
            .any(|usage| f.output.contains(usage))
}

/// Whether `ideviceinstaller` failed because the phone was not there to talk to, as it prints
/// it (ideviceinstaller.c): no such device on usbmuxd, or lockdown or the installation proxy
/// not answering. What a phone mid re-enumeration answers at once instead of hanging.
fn device_gone(f: &Failure) -> bool {
    f.code == "cleanup_failed"
        && !f.timed_out
        && [
            "No device found",
            "Could not connect to lockdownd",
            "Could not start com.apple.mobile.installation_proxy",
            "Could not connect to installation_proxy",
        ]
        .iter()
        .any(|gone| f.output.contains(gone))
}

/// The subcommand form's answer or, from an `ideviceinstaller` before 1.1.2, the flag form's
/// (run only then). A failure of both names both.
async fn or_flag_form(
    first: Result<String, Failure>,
    flag_form: impl std::future::Future<Output = Result<String, Failure>>,
) -> Result<String, Failure> {
    match first {
        Err(f) if knows_only_flags(&f) => flag_form.await.map_err(|second| Failure {
            message: format!("{}; then {}", f.message, second.message),
            ..second
        }),
        other => other,
    }
}

/// How long each try of an iPhone's app listing may take (`list_ios_apps`).
#[derive(Debug, Clone, Copy)]
struct ListLimits {
    first: Duration,
    /// None: one try only.
    retry: Option<Duration>,
    pause: Duration,
}

/// The first listing of a cleanup (and of a grant's baseline).
const IOS_LIST_LIMITS: ListLimits = ListLimits {
    first: STEP_TIMEOUT,
    retry: Some(STEP_TIMEOUT),
    pause: IOS_LIST_RETRY_PAUSE,
};

/// The listing that verifies the uninstalls: one try.
const IOS_VERIFY_LIMITS: ListLimits = ListLimits {
    retry: None,
    ..IOS_LIST_LIMITS
};

/// An iPhone's user apps as `ideviceinstaller` prints them. A listing that does not finish, or
/// fails because the phone is not there (`device_gone`), is tried once more after a pause: on
/// one real run (iPhone18,2, iOS 27.2.1) the phone took a new usbmuxd device id when a screen
/// capture started and again when it stopped, and an `ideviceinstaller` that started just then
/// lost its connection and never returned; one starting a moment later finds no device. Either
/// right after a recorded session must not quarantine the phone. Usage text and every other
/// failure are not tried again.
async fn list_ios_apps(program: &str, udid: &str, limits: ListLimits) -> Result<String, Failure> {
    let args = ["-u", udid, "list", "--user"];
    let first = match (tool(program, &args, limits.first).await, limits.retry) {
        (Err(f), Some(retry)) if f.timed_out || device_gone(&f) => {
            warn!(
                device = udid,
                error = f.message,
                "listing apps failed; trying once more"
            );
            tokio::time::sleep(limits.pause).await;
            tool(program, &args, retry).await.map_err(|again| Failure {
                message: format!("{}; tried again: {}", f.message, again.message),
                ..again
            })
        }
        (other, _) => other,
    };
    or_flag_form(first, tool(program, &["-u", udid, "-l"], limits.first)).await
}

/// Empties a device's clipboard, given adb's path and the serial.
pub type ClipboardWipe =
    Arc<dyn Fn(String, String) -> BoxFuture<'static, Result<Cleared>> + Send + Sync>;

/// The settings each device had at its current grant, until its cleanup puts them back, kept in
/// a file beside the Node state so a restart does not lose them. Shared with `device.configure`,
/// which records a simulator's value itself before changing it when the grant could not
/// (docs/adr/0039). Every change is written while the lock is held, so two writers never race
/// on the file.
pub struct SettingsStore {
    path: Option<PathBuf>,
    map: Mutex<BTreeMap<String, Settings>>,
}

impl SettingsStore {
    /// Read from `path` if it exists.
    pub fn open(path: PathBuf) -> SettingsStore {
        let map = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        SettingsStore {
            path: Some(path),
            map: Mutex::new(map),
        }
    }

    /// Not written anywhere (tools and tests that have no Node state).
    pub fn in_memory() -> SettingsStore {
        SettingsStore {
            path: None,
            map: Mutex::default(),
        }
    }

    pub fn get(&self, udid: &str) -> Option<Settings> {
        self.map.lock().unwrap().get(udid).cloned()
    }

    /// Replace a device's record (`None`: drop it).
    pub fn replace(&self, udid: &str, record: Option<Settings>) {
        self.update(udid, |current| *current = record.unwrap_or_default());
    }

    /// Change a device's record in place; an empty record is dropped. Written before returning.
    pub fn update(&self, udid: &str, change: impl FnOnce(&mut Settings)) {
        let mut all = self.map.lock().unwrap();
        let mut record = all.remove(udid).unwrap_or_default();
        change(&mut record);
        if !record.is_empty() {
            all.insert(udid.to_string(), record);
        }
        if let Err(e) = self.write(&all) {
            warn!(error = %e, "could not persist the settings to restore");
        }
    }

    /// Called with the lock held. The temporary file is this process's own.
    fn write(&self, all: &BTreeMap<String, Settings>) -> Result<()> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let text = serde_json::to_vec_pretty(all)?;
        let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
        std::fs::write(&tmp, text)?;
        std::fs::rename(&tmp, path).with_context(|| format!("writing {}", path.display()))
    }
}

pub struct Cleaner {
    adb: String,
    ideviceinstaller: String,
    keep: Vec<String>,
    path: PathBuf,
    baselines: Mutex<BTreeMap<String, BTreeSet<String>>>,
    baseline_timeout: Duration,
    /// Settings at each device's current grant, until its cleanup puts them back.
    settings: Arc<SettingsStore>,
    /// Screen-lock PINs sessions set through `device.configure`, until removed (docs/adr/0055).
    screen_locks: Arc<ScreenLocks>,
    wipe_clipboard: ClipboardWipe,
    /// The iPhone's own services; the attached device, except in tests.
    ios: Box<dyn IosDevice>,
    ios_settle: Duration,
    /// iPhone location simulations `device.configure` holds open.
    locations: Arc<dyn LocationSim>,
    /// Where builds to reinstall come from; `None`: this Node never reinstalls.
    builds: Option<Arc<dyn BuildSource>>,
    pending_path: PathBuf,
    pending: Mutex<BTreeMap<String, Vec<PendingApp>>>,
}

impl Cleaner {
    /// Baselines are read from `path` if it exists.
    pub fn new(adb: String, ideviceinstaller: String, keep: Vec<String>, path: PathBuf) -> Self {
        fn read<T: serde::de::DeserializeOwned + Default>(path: &Path) -> T {
            std::fs::read_to_string(path)
                .ok()
                .and_then(|text| serde_json::from_str(&text).ok())
                .unwrap_or_default()
        }
        let pending_path = path.with_extension("reinstall.json");
        Cleaner {
            adb,
            ideviceinstaller,
            keep,
            baselines: Mutex::new(read(&path)),
            settings: Arc::new(SettingsStore::open(path.with_extension("settings.json"))),
            screen_locks: Arc::new(ScreenLocks::open(path.with_extension("screen-locks.json"))),
            wipe_clipboard: Arc::new(|adb, udid| {
                Box::pin(async move {
                    // The unit tests' fake adb runs no scrcpy-server.
                    if cfg!(test) {
                        return Ok(Cleared::ReadBack);
                    }
                    crate::scrcpy::clear_clipboard(&adb, &udid).await
                })
            }),
            path,
            baseline_timeout: BASELINE_TIMEOUT,
            ios: Box::new(Usb),
            ios_settle: IOS_SETTLE,
            locations: Arc::new(IosLocations::default()),
            builds: None,
            pending: Mutex::new(read(&pending_path)),
            pending_path,
        }
    }

    /// Let cleanup clear iOS apps by reinstalling them from `builds` (the Hub's app library).
    pub fn with_builds(mut self, builds: Arc<dyn BuildSource>) -> Self {
        self.builds = Some(builds);
        self
    }

    /// Record, durably and before the app is touched, that `app` is being reinstalled (or, with
    /// `back`, that it is installed again).
    fn set_pending(&self, udid: &str, app: &PendingApp, back: bool) -> Result<(), Failure> {
        let mut all = self.pending.lock().unwrap();
        let apps = all.entry(udid.to_string()).or_default();
        apps.retain(|p| p.package_id != app.package_id);
        if !back {
            apps.push(app.clone());
        }
        if apps.is_empty() {
            all.remove(udid);
        }
        let write = || -> Result<()> {
            let text = serde_json::to_vec_pretty(&*all)?;
            let tmp = self.pending_path.with_extension("json.tmp");
            std::fs::write(&tmp, text)?;
            std::fs::rename(&tmp, &self.pending_path)?;
            Ok(())
        };
        // Not optional: without the record a cleanup that dies mid-way loses the app for good.
        write().map_err(|e| {
            failed(format!(
                "cannot record the reinstall in {}: {e}",
                self.pending_path.display()
            ))
        })
    }

    /// Share the iPhone location simulations `device.configure` holds, so cleanup ends them.
    pub fn with_locations(mut self, locations: Arc<dyn LocationSim>) -> Self {
        self.locations = locations;
        self
    }

    /// The apps `udid` had at its grant, when recorded.
    pub fn baseline(&self, udid: &str) -> Option<BTreeSet<String>> {
        self.baselines.lock().unwrap().get(udid).cloned()
    }

    /// Where the baselines of a Node with this state file are kept.
    pub fn baseline_path(state_path: &Path) -> PathBuf {
        state_path.with_extension("cleanup.json")
    }

    fn save(&self) -> Result<()> {
        // Held until the rename, so two saves never interleave on the file.
        let all = self.baselines.lock().unwrap();
        let text = serde_json::to_vec_pretty(&*all)?;
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = self
            .path
            .with_extension(format!("json.{}.tmp", std::process::id()));
        std::fs::write(&tmp, text)?;
        std::fs::rename(&tmp, &self.path)
            .with_context(|| format!("writing {}", self.path.display()))
    }

    /// The PINs `device.configure` set, shared with it so cleanup removes them.
    pub fn screen_locks(&self) -> Arc<ScreenLocks> {
        self.screen_locks.clone()
    }

    pub fn with_clipboard_wipe(mut self, wipe: ClipboardWipe) -> Self {
        self.wipe_clipboard = wipe;
        self
    }

    /// Clear an Android device's clipboard, whoever filled it: a test copies through Appium or in
    /// an app, and nothing tells the Node (docs/adr/0029). A second failure fails the round: the
    /// next user must not read it.
    async fn clear_clipboard(&self, udid: &str) -> Result<Step, Failure> {
        let wipe = || async {
            timeout(
                STEP_TIMEOUT,
                (self.wipe_clipboard)(self.adb.clone(), udid.to_string()),
            )
            .await
            .map_err(|_| failed("clearing the clipboard timed out"))?
            .map_err(|e| failed(format!("clearing the clipboard: {e:#}")))
        };
        let cleared = match wipe().await {
            Ok(cleared) => cleared,
            Err(f) => {
                warn!(
                    device = udid,
                    error = f.message,
                    "clearing the clipboard failed; trying once more"
                );
                wipe().await?
            }
        };
        Ok(done(
            "clear_clipboard",
            match cleared {
                Cleared::ReadBack => None,
                Cleared::WhileLocked => Some("not read back: the device is locked".into()),
            },
        ))
    }

    /// Remove a screen lock a session set (docs/adr/0055), first: a phone left locked with a PIN
    /// nobody knows can only be reset to factory settings, so a failure quarantines it with the
    /// PIN still recorded for the next round. A lock the Node did not set is left alone.
    async fn clear_screen_lock(&self, udid: &str) -> Result<Step, Failure> {
        let removed = screen_lock::remove_recorded(&self.adb, udid, &self.screen_locks)
            .await
            .map_err(|e| failed(format!("removing the session's screen lock: {e:#}")))?;
        Ok(match removed {
            Removed::NoneRecorded => skipped("clear_screen_lock", "no screen lock was set"),
            Removed::NotOn => done("clear_screen_lock", Some("none was on the device".into())),
            Removed::Removed => done("clear_screen_lock", Some("screen lock removed".into())),
        })
    }

    /// The settings records, shared with `device.configure` (docs/adr/0039).
    pub fn settings_store(&self) -> Arc<SettingsStore> {
        self.settings.clone()
    }

    async fn read_settings(&self, platform: Platform, udid: &str) -> Result<Settings, Failure> {
        if platform == Platform::Ios {
            return timeout(STEP_TIMEOUT, self.ios.settings(udid))
                .await
                .map_err(|_| failed("reading the iOS settings timed out"))?
                .map_err(|e| failed(format!("reading the iOS settings: {e:#}")));
        }
        let script = settings_read_script();
        let out = tool(&self.adb, &["-s", udid, "shell", &script], STEP_TIMEOUT).await?;
        let mut settings = parse_settings(&out);
        let expected = ANDROID_SETTINGS.len() + ANDROID_STATE.len();
        if settings.len() != expected {
            return Err(failed(format!(
                "read {} of {expected} settings",
                settings.len(),
            )));
        }
        clock_to_offset(&mut settings, Utc::now().timestamp());
        Ok(settings)
    }

    /// Called on a grant: the settings now are what this lease's cleanup puts back.
    pub async fn remember_settings(&self, platform: Option<Platform>, udid: &str) {
        let Some(platform) = platform else { return };
        if crate::simulator::is_simulator(udid) {
            return self.remember_simulator_settings(udid).await;
        }
        let read = timeout(self.baseline_timeout, self.read_settings(platform, udid))
            .await
            .unwrap_or_else(|_| Err(failed("reading settings timed out")));
        match read {
            Ok(settings) => self.settings.replace(udid, Some(settings)),
            Err(e) => {
                // Never restore an older lease's values over this one's.
                self.settings.replace(udid, None);
                warn!(
                    device = udid,
                    error = e.message,
                    "could not read the settings to restore"
                );
            }
        }
    }

    /// A simulator's grant record, through simctl (docs/adr/0039). It is merged, never
    /// replaced: a value already recorded is older and is the one to put back, whether a
    /// cleanup that failed left it or `device.configure` recorded it before changing the
    /// setting. The grant normally booted the simulator already (`remember_baseline`).
    async fn remember_simulator_settings(&self, udid: &str) {
        let read = timeout(SIMULATOR_SETTINGS_TIMEOUT, crate::simulator::settings(udid))
            .await
            .unwrap_or_else(|_| Err(anyhow::anyhow!("timed out")));
        match read {
            Ok(now) => self.settings.update(udid, |record| {
                for (name, value) in now {
                    record.entry(name).or_insert(value);
                }
            }),
            Err(e) => warn!(
                device = udid,
                error = %e,
                "could not read the simulator's settings to restore"
            ),
        }
    }

    /// Put back the settings recorded at the grant, except `later` (kept recorded for a second
    /// call); the step, named `step`, says which ones changed.
    async fn restore_settings(
        &self,
        step: &'static str,
        platform: Platform,
        udid: &str,
        later: &[&str],
    ) -> Result<Step, Failure> {
        let Some(mut wanted) = self.settings.get(udid) else {
            return Ok(skipped(step, "no settings were recorded at the grant"));
        };
        wanted.retain(|name, _| !later.contains(&name.as_str()));
        let now = self.read_settings(platform, udid).await?;
        let differing = |now: &Settings| match platform {
            Platform::Android => android_differences(&wanted, now),
            Platform::Ios => ios_settings_to_restore(&wanted, now)
                .into_iter()
                .map(|(name, _)| name)
                .collect(),
        };
        let changed = differing(&now);
        if !changed.is_empty() {
            match platform {
                Platform::Android => self.restore_android(udid, &wanted, &now, &changed).await?,
                Platform::Ios => {
                    for (name, value) in ios_settings_to_restore(&wanted, &now) {
                        timeout(STEP_TIMEOUT, self.ios.set_setting(udid, &name, &value))
                            .await
                            .map_err(|_| failed(format!("writing {name} timed out")))?
                            .map_err(|e| failed(format!("{e:#}")))?;
                        if name == LANGUAGE {
                            // The device is not handed out while its home screen restarts.
                            tokio::time::sleep(LANGUAGE_SETTLE).await;
                        }
                    }
                }
            }
            // A radio reports its new state a few seconds after `svc` asks for it.
            let radios = |names: &[String]| {
                names
                    .iter()
                    .all(|n| n == RADIO_WIFI || n == RADIO_DATA || n == RADIO_AIRPLANE)
            };
            let deadline = tokio::time::Instant::now() + RADIO_SETTLE;
            let mut left;
            loop {
                let now = self.read_settings(platform, udid).await?;
                left = differing(&now);
                if platform == Platform::Android {
                    self.accept_data_setting(udid, &wanted, &now, &mut left)
                        .await?;
                }
                if left.is_empty() || !radios(&left) || tokio::time::Instant::now() >= deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            if !left.is_empty() {
                return Err(failed(format!(
                    "settings not restored: {}",
                    left.join(", ")
                )));
            }
        }
        if later.is_empty() {
            self.settings.replace(udid, None);
        }
        Ok(done(
            step,
            Some(if changed.is_empty() {
                "none changed".into()
            } else {
                format!("restored {}", changed.join(", "))
            }),
        ))
    }

    /// Android: the zone and clock first (the automatic switches come back with the plain
    /// settings after them), then locale, density and dark mode, then the plain settings.
    async fn restore_android(
        &self,
        udid: &str,
        wanted: &Settings,
        now: &Settings,
        changed: &[String],
    ) -> Result<(), Failure> {
        let adb = self.adb.as_str();
        let value = |name: &str| wanted.get(name).cloned().flatten().unwrap_or_default();
        let fail = |e: anyhow::Error| failed(format!("{e:#}"));
        let shell = |script: String| async move {
            tool(adb, &["-s", udid, "shell", &script], STEP_TIMEOUT).await
        };
        // Airplane mode first (docs/adr/0032): switching it moves Wi-Fi by itself (wifi_on 1 and
        // 3), so the radios are compared again only after it, including one that matched before.
        let airplane = changed.iter().any(|n| n == RADIO_AIRPLANE);
        if airplane {
            let want = value(RADIO_AIRPLANE);
            let verb = match want.as_str() {
                "on" => "enable",
                "off" => "disable",
                other => {
                    return Err(failed(format!(
                        "recorded {RADIO_AIRPLANE} is unusable: {other:?}"
                    )))
                }
            };
            shell(format!("cmd connectivity airplane-mode {verb}")).await?;
            let deadline = tokio::time::Instant::now() + RADIO_SETTLE;
            while self.android_state(udid, RADIO_AIRPLANE).await?.as_deref() != Some(want.as_str())
                && tokio::time::Instant::now() < deadline
            {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            // Wi-Fi follows airplane mode a moment after the setting does (measured within 1 s).
            tokio::time::sleep(AIRPLANE_RADIO_SETTLE).await;
        }
        for name in [RADIO_WIFI, RADIO_DATA] {
            if !airplane && !changed.iter().any(|n| n == name) {
                continue;
            }
            let then = value(name);
            let verb = match then.as_str() {
                "on" => "enable",
                "off" => "disable",
                // Unknown at the grant: never compared, never touched.
                "" if !changed.iter().any(|n| n == name) => continue,
                other => return Err(failed(format!("recorded {name} is unusable: {other:?}"))),
            };
            if self.android_state(udid, name).await?.as_deref() == Some(then.as_str()) {
                continue;
            }
            let radio = if name == RADIO_WIFI { "wifi" } else { "data" };
            shell(format!("svc {radio} {verb}")).await?;
        }
        for name in changed {
            match name.as_str() {
                TIME_ZONE => {
                    let zone = value(TIME_ZONE);
                    if !device_config::valid_time_zone(&zone) {
                        return Err(failed(format!(
                            "cannot put back {TIME_ZONE}: recorded as {zone:?}"
                        )));
                    }
                    shell(format!("cmd alarm set-timezone {zone}")).await?;
                }
                CLOCK_OFFSET => {
                    let offset: i64 = value(CLOCK_OFFSET).parse().unwrap_or(0);
                    let ms = (Utc::now().timestamp() + offset) * 1000;
                    shell(format!("cmd alarm set-time {ms}")).await?;
                }
                LOCALE => {
                    let tag = value(LOCALE);
                    let locale = device_config::Locale::parse(&tag).ok_or_else(|| {
                        failed(format!("cannot put back {LOCALE}: recorded as {tag:?}"))
                    })?;
                    // Only a session that had Appium Settings can have changed it, so it is there.
                    device_config::ensure_settings_app(adb, None, udid, true, false)
                        .await
                        .map_err(|f| failed(f.message))?;
                    device_config::android_set_locale(adb, udid, &locale)
                        .await
                        .map_err(fail)?;
                }
                DENSITY => {
                    let dpi: u32 = value(DENSITY)
                        .parse()
                        .map_err(|_| failed("recorded density is unusable"))?;
                    device_config::android_set_density(adb, udid, dpi)
                        .await
                        .map_err(fail)?;
                }
                APPOP_AGENT_VPN => {
                    shell("appops set dev.xenon.agent ACTIVATE_VPN default".into()).await?;
                }
                NIGHT => {
                    let night = value(NIGHT);
                    if !["yes", "no", "auto"].contains(&night.as_str()) {
                        return Err(failed(format!("recorded night mode is unusable: {night}")));
                    }
                    device_config::android_set_night(adb, udid, &night)
                        .await
                        .map_err(|f| failed(f.message))?;
                }
                _ => {}
            }
        }
        let (script, _) = settings_restore_script(wanted, now);
        if !script.is_empty() {
            shell(script).await?;
        }
        Ok(())
    }

    /// Mobile data counts as put back once its setting is (`data_judged_by_setting`): a SIM still
    /// registering after airplane mode is not a cleanup failure, and the device is not
    /// quarantined for it. A setting that did not take still differs.
    async fn accept_data_setting(
        &self,
        udid: &str,
        wanted: &Settings,
        now: &Settings,
        left: &mut Vec<String>,
    ) -> Result<(), Failure> {
        if !left.iter().any(|n| n == RADIO_DATA) {
            return Ok(());
        }
        let Some(then) = data_judged_by_setting(wanted, now) else {
            return Ok(());
        };
        let setting = tool(
            &self.adb,
            &["-s", udid, "shell", DATA_SETTING_READ],
            STEP_TIMEOUT,
        )
        .await?;
        if setting.trim() == then {
            info!(
                device = udid,
                data = then,
                "mobile data's setting is back; the SIM has not reported ready yet"
            );
            left.retain(|n| n != RADIO_DATA);
        }
        Ok(())
    }

    /// One `ANDROID_STATE` value now; `None` when the device does not say.
    async fn android_state(&self, udid: &str, name: &str) -> Result<Option<String>, Failure> {
        let Some((_, read)) = ANDROID_STATE.iter().find(|(n, _)| *n == name) else {
            return Ok(None);
        };
        let out = tool(
            &self.adb,
            &["-s", udid, "shell", &format!("echo \"@@{name}=$({read})\"")],
            STEP_TIMEOUT,
        )
        .await?;
        Ok(parse_settings(&out)
            .remove(name)
            .flatten()
            .filter(|v| !v.is_empty()))
    }

    /// The configuration part of a cleanup alone, in cleanup's order: the simulated location,
    /// the recorded settings, and on iOS the language last. For real-device checks of
    /// `device.configure` on phones whose apps must not be touched (`examples/configure_device`).
    pub async fn restore_configuration(
        &self,
        platform: Platform,
        udid: &str,
    ) -> Result<Vec<Step>, (String, String)> {
        let err = |f: Failure| (f.code.to_string(), f.message);
        let mut steps = Vec::new();
        if platform == Platform::Android {
            steps.push(self.clear_screen_lock(udid).await.map_err(err)?);
        }
        steps.push(self.stop_location(platform, udid).await.map_err(err)?);
        let later: &[&str] = match platform {
            Platform::Android => &[],
            Platform::Ios => &[LANGUAGE],
        };
        steps.push(
            self.restore_settings("restore_settings", platform, udid, later)
                .await
                .map_err(err)?,
        );
        if platform == Platform::Ios {
            steps.push(
                self.restore_settings("restore_language", platform, udid, &[])
                    .await
                    .map_err(err)?,
            );
        }
        Ok(steps)
    }

    /// What was recorded at the grant for a device, if anything.
    pub fn recorded_settings(&self, udid: &str) -> Option<Settings> {
        self.settings.get(udid)
    }

    /// End a simulated location: Appium Settings' mock location service on Android, the held
    /// developer connection on iOS.
    async fn stop_location(&self, platform: Platform, udid: &str) -> Result<Step, Failure> {
        match platform {
            Platform::Android => {
                let shell = |script: String| async move {
                    tool(&self.adb, &["-s", udid, "shell", &script], STEP_TIMEOUT).await
                };
                // Not `pm path`: it exits 1 for a package that is not there (measured on an API 33
                // emulator). `pm list packages` exits 0 and its output says.
                let listed = shell(format!("pm list packages {SETTINGS_APP}")).await?;
                if !settings_app_listed(&listed)? {
                    return Ok(skipped("stop_location", "Appium Settings is not installed"));
                }
                device_config::android_stop_location(&self.adb, udid)
                    .await
                    .map_err(|e| failed(format!("{e:#}")))?;
                Ok(done("stop_location", None))
            }
            Platform::Ios => {
                let cleared = timeout(STEP_TIMEOUT, self.locations.clear(udid))
                    .await
                    .map_err(|_| failed("stopping the simulated location timed out"))?
                    .map_err(|e| failed(format!("stopping the simulated location: {e:#}")))?;
                Ok(if cleared {
                    done("stop_location", Some("simulated location cleared".into()))
                } else {
                    skipped("stop_location", "no location was simulated")
                })
            }
        }
    }

    fn set_baseline(&self, udid: &str, apps: BTreeSet<String>) {
        self.baselines
            .lock()
            .unwrap()
            .insert(udid.to_string(), apps);
        if let Err(e) = self.save() {
            warn!(error = %e, "could not persist the cleanup baseline");
        }
    }

    /// Called on a grant: the apps present now are the device's baseline, unless one is known.
    pub async fn remember_baseline(&self, platform: Option<Platform>, udid: &str) {
        let simulator = crate::simulator::is_simulator(udid);
        if self.baselines.lock().unwrap().contains_key(udid) {
            if simulator {
                // Running for the grant's settings record, which follows.
                let booted = timeout(SIMULATOR_GRANT_BOOT_TIMEOUT, crate::simulator::boot(udid))
                    .await
                    .unwrap_or_else(|_| Err(anyhow::anyhow!("timed out")));
                if let Err(e) = booted {
                    warn!(device = udid, error = %e, "could not boot the simulator at its grant");
                }
            }
            return;
        }
        let Some(platform) = platform else { return };
        // A simulator may need a cold boot and the wait for its app list first (`installed`),
        // far longer than the listing's 10 s.
        let limit = if simulator {
            SIMULATOR_BASELINE_TIMEOUT
        } else {
            self.baseline_timeout
        };
        let listed = timeout(limit, self.installed(platform, udid, IOS_LIST_LIMITS))
            .await
            .unwrap_or_else(|_| Err(failed("listing apps timed out")));
        match listed {
            Ok(apps) => {
                info!(
                    device = udid,
                    apps = apps.len(),
                    "cleanup baseline recorded"
                );
                self.set_baseline(udid, apps);
            }
            Err(e) => warn!(
                device = udid,
                error = e.message,
                "could not record the cleanup baseline"
            ),
        }
    }

    /// `ios`: how an iPhone's listing is tried (`list_ios_apps`).
    async fn installed(
        &self,
        platform: Platform,
        udid: &str,
        ios: ListLimits,
    ) -> Result<BTreeSet<String>, Failure> {
        if crate::simulator::is_simulator(udid) {
            // listapps needs a running simulator; a shut-down one is booted, and listed only
            // once its user apps show (docs/adr/0039).
            return crate::simulator::user_apps_booting(udid)
                .await
                .map_err(|e| failed(format!("listing the simulator's apps: {e:#}")));
        }
        match platform {
            Platform::Android => {
                let out = tool(
                    &self.adb,
                    &["-s", udid, "shell", "pm", "list", "packages", "-3"],
                    STEP_TIMEOUT,
                )
                .await?;
                Ok(parse_pm_packages(&out))
            }
            Platform::Ios => {
                let out = list_ios_apps(&self.ideviceinstaller, udid, ios).await?;
                Ok(parse_ios_apps(&out))
            }
        }
    }

    /// Signing and version of the apps on an iPhone. An error is a reason, not a failed
    /// cleanup: a Node whose `ideviceinstaller` cannot say leaves app data alone and reports that.
    async fn ios_app_info(&self, udid: &str) -> Result<BTreeMap<String, IosApp>, String> {
        let mut args = vec!["-u", udid, "list", "--user", "--xml"];
        for attribute in [
            "CFBundleIdentifier",
            "CFBundleShortVersionString",
            "CFBundleVersion",
            "SignerIdentity",
            "Entitlements",
        ] {
            args.extend(["-a", attribute]);
        }
        let out = or_flag_form(
            tool(&self.ideviceinstaller, &args, STEP_TIMEOUT).await,
            tool(
                &self.ideviceinstaller,
                &["-u", udid, "-l", "-o", "xml"],
                STEP_TIMEOUT,
            ),
        )
        .await
        .map_err(|f| f.message)?;
        parse_ios_app_info(&out)
    }

    async fn ios_uninstall(&self, udid: &str, app: &str, limit: Duration) -> Result<(), Failure> {
        let args = ["-u", udid, "uninstall", app];
        or_flag_form(
            tool(&self.ideviceinstaller, &args, limit).await,
            tool(&self.ideviceinstaller, &["-u", udid, "-U", app], limit),
        )
        .await?;
        Ok(())
    }

    /// Install a build, at most until `deadline`. One more try after a failure: by now the app
    /// is off the device, and a second attempt is cheaper than a quarantined phone without it.
    async fn ios_install(
        &self,
        udid: &str,
        file: &Path,
        deadline: tokio::time::Instant,
    ) -> Result<(), Failure> {
        let path = file.display().to_string();
        let mut last = failed("no time left to install");
        for _ in 0..2 {
            let limit = deadline
                .saturating_duration_since(tokio::time::Instant::now())
                .saturating_sub(REINSTALL_TAIL);
            if limit < Duration::from_secs(5) {
                break;
            }
            let args = ["-u", udid, "install", path.as_str()];
            match tool(&self.ideviceinstaller, &args, limit).await {
                // ideviceinstaller reports some refusals with exit status 0.
                Ok(out) if !out.contains("ERROR") => return Ok(()),
                Ok(out) => last = failed(out.lines().last().unwrap_or("ERROR").trim()),
                Err(f) => last = f,
            }
        }
        Err(last)
    }

    /// Clear apps the phone will not open to the Mac by uninstalling each and installing the
    /// same build again from the Hub's app library, and finish any reinstall an earlier cleanup
    /// left half done. Nothing is uninstalled before its build is here and verified, and from
    /// then on any failure fails the cleanup: the device is short of an app it had.
    #[allow(clippy::too_many_arguments)]
    async fn reinstall_ios(
        &self,
        udid: &str,
        round: &Round<'_>,
        candidates: &[String],
        info: &BTreeMap<String, IosApp>,
        installed: &BTreeSet<String>,
        report: &mut Report,
    ) -> Result<Step, Failure> {
        const STEP: &str = "reinstall_apps";
        // Removed by an earlier cleanup and not back yet. One an operator has put back is done.
        let recorded = self
            .pending
            .lock()
            .unwrap()
            .get(udid)
            .cloned()
            .unwrap_or_default();
        let mut missing = Vec::new();
        for app in recorded {
            if installed.contains(&app.package_id) {
                self.set_pending(udid, &app, true)?;
            } else {
                missing.push(app);
            }
        }
        if missing.is_empty() && candidates.is_empty() {
            return Ok(done(STEP, Some("0 app(s)".into())));
        }
        let Some(builds) = self.builds.as_ref().filter(|_| round.reinstall) else {
            if let Some(app) = missing.first() {
                return Err(failed(format!(
                    "{} was uninstalled to be reinstalled by an earlier cleanup, and the Hub offers no build to put it back",
                    app.package_id
                )));
            }
            return Ok(skipped(
                STEP,
                format!(
                    "{} app(s) keep their data: the Hub offers no builds to reinstall them from",
                    candidates.len()
                ),
            ));
        };
        let left = |deadline: tokio::time::Instant| {
            deadline.saturating_duration_since(tokio::time::Instant::now())
        };

        for app in &missing {
            let lost = |why: String| {
                failed(format!(
                    "{} was uninstalled to be reinstalled and could not be put back: {why}",
                    app.package_id
                ))
            };
            let wanted = Installed {
                package_id: app.package_id.clone(),
                version: app.version.clone(),
                build_number: app.build_number.clone(),
            };
            let fetched = timeout(
                left(round.deadline),
                builds.fetch(round.command_id, udid, &wanted),
            )
            .await
            .map_err(|_| lost("fetching its build took too long".into()))?
            .map_err(|e| lost(format!("{e:#}")))?;
            let file = match fetched {
                Fetched::Build(file) => file,
                Fetched::None(reason) => return Err(lost(reason)),
            };
            self.ios_install(udid, file.path(), round.deadline)
                .await
                .map_err(|f| lost(f.message))?;
            self.set_pending(udid, app, true)?;
            report.reinstalled.push(app.package_id.clone());
        }

        let mut no_build = 0;
        let mut notes = Vec::new();
        for id in candidates {
            let app = info.get(id).cloned().unwrap_or_default();
            let wanted = Installed {
                package_id: id.clone(),
                version: app.version,
                build_number: app.build_number,
            };
            // The download comes out of the same time; it must leave enough to finish.
            let spare = left(round.deadline).saturating_sub(REINSTALL_MIN_BUDGET);
            if spare.is_zero() {
                notes.push(format!("{id}: not enough time left"));
                continue;
            }
            let fetched = timeout(spare, builds.fetch(round.command_id, udid, &wanted)).await;
            let file = match fetched {
                Ok(Ok(Fetched::Build(file))) => file,
                Ok(Ok(Fetched::None(_))) => {
                    no_build += 1;
                    continue;
                }
                Ok(Err(e)) => {
                    notes.push(format!("{id}: {e:#}"));
                    continue;
                }
                Err(_) => {
                    notes.push(format!("{id}: fetching its build took too long"));
                    continue;
                }
            };
            // Nothing has been touched yet; from here the app is at stake.
            let pending = PendingApp {
                package_id: id.clone(),
                version: wanted.version.clone(),
                build_number: wanted.build_number.clone(),
            };
            self.set_pending(udid, &pending, false)?;
            self.ios_uninstall(udid, id, REINSTALL_UNINSTALL_TIMEOUT)
                .await?;
            self.ios_install(udid, file.path(), round.deadline)
                .await
                .map_err(|f| {
                    failed(format!(
                        "{id} was uninstalled and could not be installed again: {}",
                        f.message
                    ))
                })?;
            self.set_pending(udid, &pending, true)?;
            report.cleared.push(id.clone());
            report.reinstalled.push(id.clone());
        }

        let mut detail = format!("{} app(s)", report.reinstalled.len());
        if no_build > 0 {
            detail = format!("{detail}; {no_build} have no matching build in the app library");
        }
        if !notes.is_empty() {
            detail = format!("{detail}; not reinstalled: {}", notes.join("; "));
        }
        Ok(match report.reinstalled.is_empty() {
            true => skipped(STEP, detail),
            false => done(STEP, Some(detail)),
        })
    }

    async fn wipe_ios(&self, udid: &str, app: &str) -> Result<bool, Failure> {
        timeout(STEP_TIMEOUT, self.ios.wipe_container(udid, app))
            .await
            .map_err(|_| failed(format!("clearing {app} timed out")))?
            .map_err(|e| failed(format!("clearing {app}: {e:#}")))
    }

    /// Stop each app, then empty its data container, until the containers stay empty. Stopping
    /// comes first and is not optional: a running app keeps its preferences and memory through a
    /// wipe of its files.
    async fn clear_ios(
        &self,
        udid: &str,
        signing: Result<(), String>,
        plan: &Plan,
        runners: &mut Runners,
        report: &mut Report,
    ) -> Result<Step, Failure> {
        const STEP: &str = "clear_app_data";
        if let Err(reason) = signing {
            return Ok(skipped(
                STEP,
                format!("could not tell which apps are development-signed: {reason}"),
            ));
        }
        let left = match plan.left.len() {
            0 => String::new(),
            n => format!(
                "{n} app(s) keep their data: only development-signed apps open their data to the Mac"
            ),
        };
        if plan.clear.is_empty() {
            return Ok(match left.is_empty() {
                true => done(STEP, Some("0 app(s)".into())),
                false => skipped(STEP, left),
            });
        }
        let Some(runner) = runners.get_or_start().await? else {
            return Ok(skipped(
                STEP,
                format!(
                    "{} development-signed app(s) not cleared: stopping them first needs the input runner (XENON_IOS_INPUT_XCTESTRUN)",
                    plan.clear.len()
                ),
            ));
        };
        for app in &plan.clear {
            timeout(STEP_TIMEOUT, runner.terminate(app))
                .await
                .map_err(|_| failed(format!("stopping {app} timed out")))?
                .map_err(|e| failed(format!("stopping {app}: {e:#}")))?;
            self.wipe_ios(udid, app).await?;
        }
        // One wait for all of them: wipe again whatever iOS wrote back, until nothing has
        // come back for the whole settle time.
        let started = tokio::time::Instant::now();
        let mut quiet_since = started;
        while quiet_since.elapsed() < self.ios_settle {
            tokio::time::sleep(self.ios_settle / 8).await;
            for app in &plan.clear {
                if self.wipe_ios(udid, app).await? {
                    if started.elapsed() > IOS_SETTLE_LIMIT {
                        return Err(failed(format!("the data of {app} keeps coming back")));
                    }
                    quiet_since = tokio::time::Instant::now();
                }
            }
        }
        report.cleared.extend(plan.clear.iter().cloned());
        let mut detail = format!("{} app(s)", plan.clear.len());
        if !left.is_empty() {
            detail = format!("{detail}; {left}");
        }
        Ok(done(STEP, Some(detail)))
    }

    /// Carry out a `device.cleanup` command. `appium_stopped` is how many Appium sessions the
    /// caller stopped for the device; `runners` reaches its iOS input runner.
    pub async fn run(
        &self,
        command: &Command,
        platform: Option<Platform>,
        appium_stopped: usize,
        runners: Runners,
    ) -> CommandResult {
        let id = &command.command_id;
        let udid = &command.device_udid;
        let Some(platform) = platform else {
            return CommandResult::error(id, "device_unreachable", "the device is not attached");
        };
        let budget = DateTime::parse_from_rfc3339(&command.deadline)
            .ok()
            .and_then(|d| (d.with_timezone(&Utc) - Utc::now()).to_std().ok())
            .map(|left| {
                left.saturating_sub(DEADLINE_MARGIN)
                    .max(Duration::from_secs(1))
            })
            .unwrap_or(STEP_TIMEOUT);
        let round = Round {
            command_id: id,
            reinstall: command.params.get("reinstall").and_then(Value::as_bool) == Some(true),
            deadline: tokio::time::Instant::now() + budget,
        };
        let outcome = timeout(
            budget,
            self.clean(platform, udid, appium_stopped, runners, &round),
        )
        .await;
        match outcome {
            Ok(Ok(report)) => {
                info!(
                    device = udid,
                    uninstalled = report.uninstalled.len(),
                    cleared = report.cleared.len(),
                    "device cleaned"
                );
                CommandResult::ok(
                    id,
                    object(json!({
                        "steps": report.steps,
                        "uninstalled": report.uninstalled,
                        "cleared": report.cleared,
                    })),
                )
            }
            Ok(Err(mut failure)) => {
                if self.went_away(platform, udid, Some(&failure)).await {
                    failure.code = "device_unreachable";
                }
                warn!(
                    device = udid,
                    code = failure.code,
                    error = failure.message,
                    "cleanup failed"
                );
                CommandResult::error(id, failure.code, failure.message)
            }
            Err(_) => {
                warn!(device = udid, "cleanup did not finish before its deadline");
                CommandResult::error(
                    id,
                    if self.went_away(platform, udid, None).await {
                        "device_unreachable"
                    } else {
                        "cleanup_timeout"
                    },
                    format!("cleanup did not finish within {} s", budget.as_secs()),
                )
            }
        }
    }

    /// Put an iPhone back to portrait through the input runner. A read-back that still says
    /// landscape fails the round; one that could not be read is noted, not failed, and a runner
    /// that cannot start skips the step with a warning.
    async fn upright_ios(&self, runners: &mut Runners) -> Result<Step, Failure> {
        const STEP: &str = "orientation";
        let runner = match runners.try_get().await {
            Ok(Some(runner)) => runner,
            Ok(None) => {
                return Ok(skipped(
                    STEP,
                    "putting the iPhone back to portrait needs the input runner (XENON_IOS_INPUT_XCTESTRUN)",
                ))
            }
            Err(reason) => {
                warn!(reason, "iPhone left as it is: no input runner to turn it upright");
                return Ok(skipped(STEP, reason));
            }
        };
        let shown = timeout(STEP_TIMEOUT, runner.set_orientation(Orientation::Portrait))
            .await
            .map_err(|_| failed("putting the iPhone back to portrait timed out"))?
            .map_err(|e| failed(format!("putting the iPhone back to portrait: {e:#}")))?;
        match shown {
            Shown::Portrait => Ok(done(STEP, None)),
            Shown::Unknown => Ok(done(STEP, Some("not read back".into()))),
            Shown::Landscape => Err(failed(
                "the iPhone stayed in landscape after being asked to turn back to portrait",
            )),
        }
    }

    /// Whether a failed or overrun round says only that the phone went away: its cable was pulled,
    /// or it re-enumerated, at whatever step. The Hub then cleans it when it is back instead of
    /// quarantining it.
    async fn went_away(&self, platform: Platform, udid: &str, failure: Option<&Failure>) -> bool {
        if crate::simulator::is_simulator(udid) {
            return false;
        }
        if failure.is_some_and(|f| f.code != "cleanup_failed") {
            return false;
        }
        match platform {
            Platform::Android => {
                match tool(&self.adb, &["-s", udid, "get-state"], ATTACHED_TIMEOUT).await {
                    Ok(state) => state.trim() != "device",
                    Err(f) => f.code == "cleanup_failed" && !f.timed_out,
                }
            }
            Platform::Ios => {
                failure.is_some_and(device_gone)
                    || timeout(ATTACHED_TIMEOUT, self.ios.attached(udid)).await == Ok(false)
            }
        }
    }

    async fn clean(
        &self,
        platform: Platform,
        udid: &str,
        appium_stopped: usize,
        mut runners: Runners,
        round: &Round<'_>,
    ) -> Result<Report, Failure> {
        let result = self
            .clean_device(platform, udid, appium_stopped, &mut runners, round)
            .await;
        // Also after a failure: a runner started for this cleanup must not outlive it.
        runners.finish().await;
        result
    }

    /// A simulator's round (docs/adr/0039): the apps the session added are uninstalled, the
    /// others stopped (which leaves the home screen), privacy permissions reset, a simulated
    /// location cleared, and the appearance and locale recorded at the grant put back (a locale
    /// change restarts the home screen, so it is done last). The data of apps that were there before
    /// the lease is left: a simulator offers no way to clear it short of erasing everything.
    async fn clean_simulator(&self, udid: &str, mut report: Report) -> Result<Report, Failure> {
        use crate::simulator;
        let installed = self.installed(Platform::Ios, udid, IOS_LIST_LIMITS).await?;
        report.steps.push(done("boot", None));
        let baseline = self.baselines.lock().unwrap().get(udid).cloned();
        let plan = plan(
            baseline.as_ref(),
            &installed,
            &self.keep,
            Some(&BTreeSet::new()),
        );
        for app in &plan.uninstall {
            simulator::uninstall(udid, app)
                .await
                .map_err(|e| failed(format!("uninstall {app}: {e:#}")))?;
            report.uninstalled.push(app.clone());
        }
        report.steps.push(match &baseline {
            Some(_) => done(
                "uninstall",
                Some(format!("{} app(s) removed", plan.uninstall.len())),
            ),
            None => skipped("uninstall", "no baseline known for this device yet"),
        });
        for app in plan.left.iter().filter(|a| installed.contains(*a)) {
            simulator::terminate(udid, app)
                .await
                .map_err(|e| failed(format!("stopping {app}: {e:#}")))?;
        }
        report.steps.push(skipped(
            "clear_data",
            format!(
                "{} app(s) stopped; a simulator's app data is kept (only erasing clears it)",
                plan.left.len()
            ),
        ));
        simulator::reset_privacy(udid)
            .await
            .map_err(|e| failed(format!("resetting privacy: {e:#}")))?;
        report.steps.push(done("privacy", None));
        simulator::clear_location(udid)
            .await
            .map_err(|e| failed(format!("clearing the simulated location: {e:#}")))?;
        report.steps.push(done("stop_location", None));
        // Appearance and locale as recorded at the grant (kept in the settings file, so a Node
        // restart in between does not lose them); the record goes only once they are back.
        match self.recorded_settings(udid) {
            None => report.steps.push(skipped(
                "restore_settings",
                "no settings were recorded at the grant",
            )),
            Some(record) => {
                let changed = simulator::restore_settings(udid, &record, &self.settings)
                    .await
                    .map_err(|e| failed(format!("putting the settings back: {e:#}")))?;
                self.settings.replace(udid, None);
                report.steps.push(done(
                    "restore_settings",
                    (!changed.is_empty()).then(|| changed.join("; ")),
                ));
            }
        }
        report.steps.push(done("verify", None));
        Ok(report)
    }

    async fn clean_device(
        &self,
        platform: Platform,
        udid: &str,
        appium_stopped: usize,
        runners: &mut Runners,
        round: &Round<'_>,
    ) -> Result<Report, Failure> {
        let mut report = Report::default();
        report.steps.push(done(
            "stop_automation",
            Some(format!("{appium_stopped} Appium session(s) stopped")),
        ));
        if crate::simulator::is_simulator(udid) {
            return self.clean_simulator(udid, report).await;
        }
        if platform == Platform::Android {
            let state = tool(&self.adb, &["-s", udid, "get-state"], STEP_TIMEOUT)
                .await
                .map_err(|f| Failure {
                    code: "device_unreachable",
                    ..f
                })?;
            if state.trim() != "device" {
                return Err(Failure {
                    code: "device_unreachable",
                    message: format!("adb reports the device as {}", state.trim()),
                    ..Failure::default()
                });
            }
            report.steps.push(self.clear_screen_lock(udid).await?);
        }

        let installed = self.installed(platform, udid, IOS_LIST_LIMITS).await?;
        let baseline = self.baselines.lock().unwrap().get(udid).cloned();
        let signing = match platform {
            Platform::Android => None,
            Platform::Ios => Some(self.ios_app_info(udid).await),
        };
        let info = signing
            .as_ref()
            .and_then(|s| s.as_ref().ok())
            .cloned()
            .unwrap_or_default();
        // Signing unknown: nothing is clearable, and the step says why.
        let clearable: Option<BTreeSet<String>> = signing.as_ref().map(|_| {
            info.iter()
                .filter(|(_, app)| app.dev_signed)
                .map(|(id, _)| id.clone())
                .collect()
        });
        let plan = plan(
            baseline.as_ref(),
            &installed,
            &self.keep,
            clearable.as_ref(),
        );

        // Remove what the session installed.
        for app in &plan.uninstall {
            match platform {
                Platform::Android => {
                    let out = tool(
                        &self.adb,
                        &["-s", udid, "uninstall", app],
                        UNINSTALL_TIMEOUT,
                    )
                    .await?;
                    if !out.contains("Success") {
                        return Err(failed(format!("uninstall {app}: {}", out.trim())));
                    }
                }
                Platform::Ios => self.ios_uninstall(udid, app, UNINSTALL_TIMEOUT).await?,
            }
            report.uninstalled.push(app.clone());
        }
        report.steps.push(match &baseline {
            Some(_) => done(
                "uninstall",
                Some(format!("{} app(s)", plan.uninstall.len())),
            ),
            None => skipped("uninstall", "no baseline known for this device yet"),
        });

        // Wipe the data of the apps that stay.
        match platform {
            Platform::Android => {
                for app in &plan.clear {
                    let out = tool(
                        &self.adb,
                        &["-s", udid, "shell", "pm", "clear", app],
                        STEP_TIMEOUT,
                    )
                    .await?;
                    if !out.contains("Success") {
                        return Err(failed(format!("pm clear {app}: {}", out.trim())));
                    }
                    report.cleared.push(app.clone());
                }
                report.steps.push(done(
                    "clear_app_data",
                    Some(format!("{} app(s)", plan.clear.len())),
                ));
            }
            Platform::Ios => {
                let signing = signing.expect("read for iOS above").map(|_| ());
                // Asked before the wipe: it uses up the way to start a runner.
                let candidates = reinstall_candidates(&plan, &info, runners.available());
                let step = self
                    .clear_ios(udid, signing, &plan, runners, &mut report)
                    .await?;
                report.steps.push(step);
                let step = self
                    .reinstall_ios(udid, round, &candidates, &info, &installed, &mut report)
                    .await?;
                report.steps.push(step);
            }
        }

        // Settings the session changed. The iPhone's language comes last: writing it restarts
        // every app, the runner the home step uses included.
        report.steps.push(self.stop_location(platform, udid).await?);
        let later: &[&str] = match platform {
            Platform::Android => &[],
            Platform::Ios => &[LANGUAGE],
        };
        report.steps.push(
            self.restore_settings("restore_settings", platform, udid, later)
                .await?,
        );

        // Back to the home screen.
        match platform {
            Platform::Android => {
                // The app the session left in front is stopped first: left running behind the
                // home screen, the next session's `noReset` start finds it "already running" and
                // does not bring it forward.
                let focus = tool(
                    &self.adb,
                    &["-s", udid, "shell", "dumpsys", "window"],
                    STEP_TIMEOUT,
                )
                .await
                .ok()
                .and_then(|out| parse_focused_package(&out));
                let stopped = match focus {
                    Some(app) if stoppable(&app) => {
                        tool(
                            &self.adb,
                            &["-s", udid, "shell", "am", "force-stop", &app],
                            STEP_TIMEOUT,
                        )
                        .await?;
                        Some(app)
                    }
                    _ => None,
                };
                tool(
                    &self.adb,
                    &["-s", udid, "shell", "input", "keyevent", "KEYCODE_HOME"],
                    STEP_TIMEOUT,
                )
                .await?;
                report
                    .steps
                    .push(done("home", stopped.map(|app| format!("{app} stopped"))));
            }
            // Pressed before the rotation below: WebDriverAgent judges rotation by the front app,
            // so a landscape-only app left in front would refuse to turn. Starts a runner if none
            // runs; one that cannot start skips the step (`clean` stops it on every path).
            Platform::Ios => report.steps.push(match runners.try_get().await {
                Ok(Some(runner)) => match runner.home().await {
                    Ok(()) => done("home", None),
                    Err(e) => skipped("home", format!("input runner: {e:#}")),
                },
                Ok(None) => skipped("home", "no input runner is configured for this device"),
                Err(reason) => {
                    warn!(
                        device = udid,
                        reason, "home screen not pressed: no input runner"
                    );
                    skipped("home", reason)
                }
            }),
        }

        // Whoever turned the phone, the next session finds it upright. The runner stays the
        // one a stream runs, else one started here (`clean` stops it on every path).
        if platform == Platform::Ios && !crate::ios::is_ipad(udid) {
            report.steps.push(self.upright_ios(runners).await?);
        }

        // After the app in front is stopped, so nothing puts the text back.
        if platform == Platform::Android {
            report.steps.push(self.clear_clipboard(udid).await?);
        }

        // Port forwards. Appium's are gone with Appium; on Android also drop any other forward to
        // the device except the scrcpy forwards this Node holds open, and every reverse forward.
        match platform {
            Platform::Android => {
                let list = tool(&self.adb, &["forward", "--list"], STEP_TIMEOUT).await?;
                let mut removed = 0;
                for (local, remote) in parse_forwards(&list, udid) {
                    let scrcpy = remote.starts_with(SCRCPY_FORWARD);
                    if scrcpy && crate::scrcpy::is_live_forward(&remote) {
                        continue;
                    }
                    let removal = tool(
                        &self.adb,
                        &["-s", udid, "forward", "--remove", &local],
                        STEP_TIMEOUT,
                    )
                    .await;
                    if let Err(failure) = removal {
                        // A stream that just ended has its own guard removing the same forward;
                        // losing that race is not a failed cleanup. Only one still there is.
                        if !scrcpy {
                            return Err(failure);
                        }
                        let again = tool(&self.adb, &["forward", "--list"], STEP_TIMEOUT).await?;
                        if parse_forwards(&again, udid)
                            .iter()
                            .any(|(l, _)| *l == local)
                        {
                            return Err(failure);
                        }
                        continue;
                    }
                    removed += 1;
                }
                let reverse = tool(
                    &self.adb,
                    &["-s", udid, "reverse", "--remove-all"],
                    STEP_TIMEOUT,
                )
                .await
                .err()
                .map(|f| format!("; reverse not removed: {}", f.message))
                .unwrap_or_default();
                report.steps.push(done(
                    "forwards",
                    Some(format!("{removed} forward(s) removed{reverse}")),
                ));
            }
            Platform::Ios => report.steps.push(done(
                "forwards",
                Some("the Node keeps no forwards for iOS outside Appium and live streams".into()),
            )),
        }

        // Verify: whatever should be gone must be.
        // One try: a retry here as well could carry the round past the Hub's deadline.
        let after = self.installed(platform, udid, IOS_VERIFY_LIMITS).await?;
        let left: Vec<&String> = plan
            .uninstall
            .iter()
            .filter(|a| after.contains(*a))
            .collect();
        if !left.is_empty() {
            return Err(failed(format!(
                "still installed after cleanup: {}",
                left.iter()
                    .map(|s| s.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            )));
        }
        if let Some(app) = report.reinstalled.iter().find(|a| !after.contains(*a)) {
            return Err(failed(format!(
                "{app} is not installed after its reinstall"
            )));
        }
        report.steps.push(done("verify", None));
        if platform == Platform::Ios {
            report.steps.push(
                self.restore_settings("restore_language", platform, udid, &[])
                    .await?,
            );
        }
        // What is on the device now is what the next session's cleanup compares against.
        self.set_baseline(udid, after);
        Ok(report)
    }
}

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_focused_app_and_never_stops_a_home_screen() {
        let settings = "  mCurrentFocus=Window{63b5ce6 u0 com.android.settings/com.android.settings.Settings}\n";
        assert_eq!(
            parse_focused_package(settings).as_deref(),
            Some("com.android.settings")
        );
        let home = "mCurrentFocus=Window{1 u0 com.sec.android.app.launcher/com.sec.android.app.launcher.activities.LauncherActivity}";
        assert!(!stoppable(&parse_focused_package(home).unwrap()));
        assert!(!stoppable("io.appium.settings"));
        assert!(stoppable("com.example.shop"));
        assert_eq!(parse_focused_package("mCurrentFocus=null"), None);
        assert_eq!(parse_focused_package("nothing here"), None);
    }

    fn set(items: &[&str]) -> BTreeSet<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn keeps_xenon_and_appium_helpers_and_configured_ids() {
        let extra = vec!["com.corp.vpn".to_string(), "com.corp.mdm.*".to_string()];
        for id in [
            "dev.xenon.InputAgent",
            "io.appium.uiautomator2.server",
            "com.facebook.WebDriverAgentRunner.xctrunner",
            "dev.example.Runner.xctrunner",
            "com.corp.vpn",
            "com.corp.mdm.agent",
        ] {
            assert!(is_kept(id, &extra), "{id}");
        }
        assert!(!is_kept("com.corp.vpnclient", &extra));
        assert!(!is_kept("com.example.shop", &extra));
    }

    #[test]
    fn parses_tool_output() {
        assert_eq!(
            parse_pm_packages("package:com.a\npackage:com.b\n\nnoise\n"),
            set(&["com.a", "com.b"])
        );
        let forwards =
            "SER tcp:5000 tcp:8200\nSER tcp:5001 localabstract:scrcpy_1a\nOTHER tcp:6000 tcp:1\n";
        assert_eq!(
            parse_forwards(forwards, "SER"),
            vec![
                ("tcp:5000".to_string(), "tcp:8200".to_string()),
                (
                    "tcp:5001".to_string(),
                    "localabstract:scrcpy_1a".to_string()
                ),
            ]
        );
        let csv = "CFBundleIdentifier, CFBundleShortVersionString, CFBundleDisplayName\n\
                   com.example.shop, \"1.2\", \"Shop\"\ndev.xenon.InputAgent.xctrunner, \"1\", \"Runner\"\n";
        assert_eq!(
            parse_ios_apps(csv),
            set(&["com.example.shop", "dev.xenon.InputAgent.xctrunner"])
        );
        let legacy = "Total: 2 apps\ncom.example.shop - Shop 1.2\ncom.example.notes - Notes 3\n";
        assert_eq!(
            parse_ios_apps(legacy),
            set(&["com.example.notes", "com.example.shop"])
        );
    }

    #[test]
    fn uninstalls_what_is_new_and_clears_the_rest() {
        let baseline = set(&["com.example.notes", "dev.xenon.agent"]);
        let installed = set(&["com.example.notes", "com.example.shop", "dev.xenon.agent"]);
        assert_eq!(
            plan(Some(&baseline), &installed, &[], None),
            Plan {
                uninstall: vec!["com.example.shop".into()],
                clear: vec!["com.example.notes".into()],
                left: vec![],
            }
        );
        // No baseline: nothing is known to be new; the data is still wiped.
        assert_eq!(
            plan(None, &installed, &[], None),
            Plan {
                uninstall: vec![],
                clear: vec!["com.example.notes".into(), "com.example.shop".into()],
                left: vec![],
            }
        );
    }

    #[test]
    fn on_ios_only_development_signed_baseline_apps_are_cleared() {
        let baseline = set(&[
            "com.corp.beta",
            "com.corp.vpn",
            "com.store.maps",
            "dev.xenon.InputAgent.xctrunner",
            "com.xenon.WebDriverAgentRunner.xctrunner",
        ]);
        let mut installed = baseline.clone();
        installed.insert("com.example.shop".into());
        // The runners and the operator's kept app are development-signed too.
        let dev_signed = set(&[
            "com.corp.beta",
            "com.corp.vpn",
            "com.example.shop",
            "dev.xenon.InputAgent.xctrunner",
            "com.xenon.WebDriverAgentRunner.xctrunner",
        ]);
        let keep = vec!["com.corp.vpn".to_string()];
        assert_eq!(
            plan(Some(&baseline), &installed, &keep, Some(&dev_signed)),
            Plan {
                // Installed in the session: removed, whatever its signing.
                uninstall: vec!["com.example.shop".into()],
                clear: vec!["com.corp.beta".into()],
                left: vec!["com.store.maps".into()],
            }
        );
        // Signing unknown: nothing is cleared, and nothing is uninstalled that was not before.
        assert_eq!(
            plan(Some(&baseline), &installed, &keep, Some(&set(&[]))),
            Plan {
                uninstall: vec!["com.example.shop".into()],
                clear: vec![],
                left: vec!["com.corp.beta".into(), "com.store.maps".into()],
            }
        );
    }

    const APPS_XML: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><array>
<dict><key>CFBundleIdentifier</key><string>com.store.maps</string>
  <key>SignerIdentity</key><string>Apple iPhone OS Application Signing</string>
  <key>CFBundleShortVersionString</key><string>9.1</string><key>CFBundleVersion</key><string>910</string>
  <key>Entitlements</key><dict><key>application-identifier</key><string>T.com.store.maps</string></dict></dict>
<dict><key>CFBundleIdentifier</key><string>com.corp.beta</string>
  <key>SignerIdentity</key><string>Apple Development: someone (ABCDE12345)</string>
  <key>CFBundleShortVersionString</key><string>2.4.1</string><key>CFBundleVersion</key><string>241</string>
  <key>Entitlements</key><dict><key>get-task-allow</key><true/></dict></dict>
<dict><key>CFBundleIdentifier</key><string>com.corp.adhoc</string>
  <key>SignerIdentity</key><string>iPhone Distribution: Corp Ltd (ABCDE12345)</string>
  <key>CFBundleVersion</key><string>7</string>
  <key>Entitlements</key><dict><key>get-task-allow</key><false/></dict></dict>
<dict><key>CFBundleIdentifier</key><string>com.corp.bare</string></dict>
</array></plist>
"#;

    #[test]
    fn reads_signing_and_version_of_ios_apps() {
        let info = parse_ios_app_info(APPS_XML).unwrap();
        assert_eq!(info.len(), 4);
        assert_eq!(
            info["com.corp.beta"],
            IosApp {
                version: Some("2.4.1".into()),
                build_number: Some("241".into()),
                dev_signed: true,
                store_signed: false,
            }
        );
        assert!(info["com.store.maps"].store_signed && !info["com.store.maps"].dev_signed);
        assert_eq!(
            info["com.corp.adhoc"],
            IosApp {
                version: None,
                build_number: Some("7".into()),
                dev_signed: false,
                store_signed: false,
            }
        );
        assert_eq!(info["com.corp.bare"], IosApp::default());
        // Tool chatter around the list does not matter; a cut or missing list is an error.
        let noisy = format!("WARNING: something\n{APPS_XML}trailing\n");
        assert_eq!(parse_ios_app_info(&noisy).unwrap(), info);
        assert!(parse_ios_app_info("ERROR: Could not connect to lockdownd").is_err());
        assert!(parse_ios_app_info(&APPS_XML[..200]).is_err());
    }

    #[test]
    fn only_apps_nothing_else_can_clear_are_candidates_for_a_reinstall() {
        let info = parse_ios_app_info(APPS_XML).unwrap();
        let plan = Plan {
            uninstall: vec!["com.example.shop".into()],
            clear: vec!["com.corp.beta".into()],
            left: vec![
                "com.corp.adhoc".into(),
                "com.store.maps".into(),
                "com.unknown.app".into(),
            ],
        };
        // A runner can stop the development-signed app, so it is wiped in place; an App Store
        // install is never replaced; an app the listing says nothing about is left alone.
        assert_eq!(reinstall_candidates(&plan, &info, true), ["com.corp.adhoc"]);
        // No runner: reinstalling is the only way left for the development-signed app.
        assert_eq!(
            reinstall_candidates(&plan, &info, false),
            ["com.corp.adhoc", "com.corp.beta"]
        );
    }

    #[test]
    fn ios_settings_are_written_back_only_where_they_differ() {
        let settings = |pairs: &[(&str, Option<&str>)]| -> Settings {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.map(str::to_string)))
                .collect()
        };
        let wanted = settings(&[
            ("AssistiveTouchEnabledByiTunes", Some("0")),
            ("MonoAudioEnabledByiTunes", Some("1")),
            ("ZoomTouchEnabledByiTunes", Some("0")),
            ("Unreported", None),
        ]);
        let now = settings(&[
            ("AssistiveTouchEnabledByiTunes", Some("1")),
            ("MonoAudioEnabledByiTunes", Some("1")),
            // ZoomTouch is no longer reported: written back all the same.
            ("Unreported", Some("1")),
        ]);
        assert_eq!(
            ios_settings_to_restore(&wanted, &now),
            [
                ("AssistiveTouchEnabledByiTunes".to_string(), "0".to_string()),
                ("ZoomTouchEnabledByiTunes".to_string(), "0".to_string()),
            ]
        );
        assert!(ios_settings_to_restore(&wanted, &wanted).is_empty());
    }

    /// A fake adb that answers like a device on which the session installed com.example.shop.
    #[cfg(unix)]
    fn fake_adb(dir: &Path) -> PathBuf {
        let log = dir.join("calls.log");
        let gone = dir.join("uninstalled");
        let script = format!(
            r#"#!/bin/sh
echo "$@" >> "{log}"
case "$*" in *lock_settings*)
{lock}
  shift 3; eval "$*"; exit ;;
esac
case "$*" in
  *get-state*) echo device ;;
  *"pm list packages -3"*)
    if [ -f "{gone}" ]; then printf 'package:com.example.notes\npackage:dev.xenon.agent\n'
    else printf 'package:com.example.notes\npackage:com.example.shop\npackage:dev.xenon.agent\n'; fi ;;
  *"uninstall com.example.shop"*) touch "{gone}"; echo Success ;;
  *"pm clear"*) echo Success ;;
  *"forward --remove tcp:5003"*) touch "{raced}"; exit 1 ;;
  *"forward --list"*)
    printf 'SER tcp:5000 tcp:8200\nSER tcp:5001 localabstract:scrcpy_cleanlive\nSER tcp:5002 localabstract:scrcpy_cleanstale\nOTHER tcp:6000 tcp:1\n'
    if [ ! -f "{raced}" ]; then printf 'SER tcp:5003 localabstract:scrcpy_cleanraced\n'; fi ;;
esac
"#,
            log = log.display(),
            gone = gone.display(),
            raced = dir.join("raced").display(),
            lock = crate::screen_lock::fake::lock_settings_function(dir, "cmd"),
        );
        let path = dir.join("adb");
        crate::test_support::write_script(&path, &script);
        path
    }

    #[test]
    fn reads_whether_appium_settings_is_listed() {
        assert!(settings_app_listed("package:io.appium.settings\n").unwrap());
        // The filter is a substring match: another package that contains the name is not it.
        assert!(!settings_app_listed("package:io.appium.settings.extra\n").unwrap());
        assert!(!settings_app_listed("").unwrap());
        assert!(settings_app_listed(
            "Exception occurred while executing 'list':\njava.lang.SecurityException"
        )
        .is_err());
        assert!(settings_app_listed("Failure [not installed for 0]").is_err());
    }

    #[test]
    fn reads_settings_and_restores_only_what_changed() {
        let out = "@@global/animator_duration_scale=1.0\r\n@@secure/default_input_method=io.appium.settings/.UnicodeIME\nnoise\n@@system/show_touches=null\n";
        let now = parse_settings(out);
        assert_eq!(now.len(), 3);
        assert_eq!(now["system/show_touches"], None);
        let mut wanted = now.clone();
        wanted.insert(
            "secure/default_input_method".into(),
            Some("com.samsung.android.honeyboard/.service.HoneyBoardService".into()),
        );
        wanted.insert("system/show_touches".into(), Some("0".into()));
        wanted.insert("global/animator_duration_scale".into(), None);
        let (script, changed) = settings_restore_script(&wanted, &now);
        assert_eq!(
            changed,
            [
                "global/animator_duration_scale",
                "secure/default_input_method",
                "system/show_touches"
            ]
        );
        assert_eq!(
            script,
            "settings delete global animator_duration_scale; \
             settings put secure default_input_method 'com.samsung.android.honeyboard/.service.HoneyBoardService'; \
             settings put system show_touches '0'"
        );
        assert_eq!(settings_restore_script(&now, &now), (String::new(), vec![]));
        assert_eq!(shell_quote("a'b;c"), r"'a'\''b;c'");
    }

    /// A fake adb whose `shell` runs the script with a `settings` command backed by files in `dir`,
    /// so the real scripts and their quoting are exercised.
    #[cfg(unix)]
    fn fake_settings_adb(dir: &Path) -> PathBuf {
        let store = dir.join("settings");
        std::fs::create_dir_all(&store).unwrap();
        let script = format!(
            r#"#!/bin/sh
case "$3" in
  shell) ;;
  *) case "$*" in *get-state*) echo device ;; esac; exit 0 ;;
esac
settings() {{
  f="{store}/$2.$3"
  case "$1" in
    get) if [ -f "$f" ]; then cat "$f"; else echo null; fi ;;
    put) printf '%s' "$4" > "$f" ;;
    delete) rm -f "$f" ;;
  esac
}}
svc() {{
  case "$1 $2" in
    "wifi enable") settings put global wifi_on 1 ;;
    "wifi disable") settings put global wifi_on 0 ;;
    "data enable") settings put global mobile_data 1 ;;
    "data disable") settings put global mobile_data 0 ;;
  esac
}}
shift 3
eval "$*"
"#,
            store = store.display()
        );
        let path = dir.join("adb");
        crate::test_support::write_script(&path, &script);
        path
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn puts_back_the_settings_a_session_changed() {
        let dir = tempfile::tempdir().unwrap();
        let adb = fake_settings_adb(dir.path());
        let store = dir.path().join("settings");
        let set = |name: &str, value: &str| std::fs::write(store.join(name), value).unwrap();
        let get = |name: &str| std::fs::read_to_string(store.join(name)).ok();
        for (ns, key) in ANDROID_SETTINGS {
            set(&format!("{ns}.{key}"), "1");
        }
        set(
            "secure.enabled_input_methods",
            "com.a/.Ime;65537:com.b/.Voice:io.appium.settings/.AppiumIME",
        );
        std::fs::remove_file(store.join("system.pointer_location")).unwrap();
        let path = dir.path().join("node.cleanup.json");
        let cleaner = Cleaner::new(
            adb.display().to_string(),
            "x".into(),
            Vec::new(),
            path.clone(),
        );
        cleaner
            .remember_settings(Some(Platform::Android), "SER")
            .await;

        // The session changes some, adds one and removes one.
        set("global.animator_duration_scale", "0");
        set(
            "secure.default_input_method",
            "io.appium.settings/.UnicodeIME",
        );
        set(
            "secure.enabled_input_methods",
            "io.appium.settings/.UnicodeIME",
        );
        set("system.pointer_location", "1");
        std::fs::remove_file(store.join("system.font_scale")).unwrap();

        // A Node restarted mid-lease still knows what to put back.
        let restarted = Cleaner::new(adb.display().to_string(), "x".into(), Vec::new(), path);
        let step = restarted
            .restore_settings("restore_settings", Platform::Android, "SER", &[])
            .await
            .unwrap();
        assert_eq!(step.status, "done");
        assert_eq!(get("global.animator_duration_scale").as_deref(), Some("1"));
        assert_eq!(get("secure.default_input_method").as_deref(), Some("1"));
        assert_eq!(
            get("secure.enabled_input_methods").as_deref(),
            Some("com.a/.Ime;65537:com.b/.Voice:io.appium.settings/.AppiumIME")
        );
        assert_eq!(get("system.pointer_location"), None);
        assert_eq!(get("system.font_scale").as_deref(), Some("1"));
        assert!(step.detail.unwrap().contains("system/pointer_location"));

        // Done once: the next cleanup has nothing recorded, and says so.
        let again = restarted
            .restore_settings("restore_settings", Platform::Android, "SER", &[])
            .await
            .unwrap();
        assert_eq!(again.status, "skipped");
    }

    /// Everything `device.configure` can change on Android is back after cleanup (CFG-020).
    #[cfg(unix)]
    #[tokio::test]
    async fn puts_back_everything_device_configure_changed() {
        use crate::device_config::fake::FakeAndroid;
        let dir = tempfile::tempdir().unwrap();
        let device = FakeAndroid::new(dir.path());
        device.set("settings/global.auto_time", "1");
        device.set("settings/global.auto_time_zone", "1");
        device.set("settings/system.font_scale", "1.1");
        let adb = device.adb.display().to_string();
        let cleaner = Cleaner::new(
            adb.clone(),
            "x".into(),
            Vec::new(),
            dir.path().join("node.cleanup.json"),
        );
        let before = Utc::now().timestamp();
        cleaner
            .remember_settings(Some(Platform::Android), "SER")
            .await;
        let after = Utc::now().timestamp();
        let recorded = cleaner.settings.get("SER").unwrap();
        assert_eq!(recorded[TIME_ZONE].as_deref(), Some("Asia/Kolkata"));
        assert_eq!(recorded[DENSITY].as_deref(), Some("420"));
        assert_eq!(recorded[NIGHT].as_deref(), Some("no"));
        // The phone's clock (offset 0) is read mid-script and compared with the Node's once the
        // script is over, so the offset is 0 less however many whole seconds the read took: on
        // a loaded machine, more than none.
        let offset: i64 = recorded[CLOCK_OFFSET].as_deref().unwrap().parse().unwrap();
        assert!((before - after..=0).contains(&offset), "{offset}");

        let config = crate::device_config::tests::android_config(
            &device.adb,
            crate::device_config::tests::granted(),
        );
        let mut command = command();
        command.command_type = xenon_proto::CommandType::DeviceConfigure;
        command.fencing_token = "7".into();
        command.params = object(json!({
            "locale": "ja-JP",
            "time_zone": "America/New_York",
            "font_scale": 2.0,
            "display_density": 560,
            "time": (Utc::now() - chrono::Duration::days(30)).to_rfc3339(),
            "location": {"latitude": 35.0, "longitude": 139.0},
        }));
        let result = config
            .run(&command, Some(Platform::Android), &|| false, &|| None)
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        // Dark mode is not offered, but a session can still change it (Appium, by hand).
        device.set("night", "yes");

        let location = cleaner
            .stop_location(Platform::Android, "SER")
            .await
            .unwrap();
        assert_eq!(location.status, "done");
        let step = cleaner
            .restore_settings("restore_settings", Platform::Android, "SER", &[])
            .await
            .unwrap();
        assert_eq!(step.status, "done", "{step:?}");
        assert_eq!(device.get("tz").unwrap(), "Asia/Kolkata");
        assert_eq!(device.get("locale").unwrap(), "en-US");
        assert_eq!(device.get("night").unwrap(), "no");
        assert_eq!(device.get("density").unwrap(), "420");
        assert_eq!(device.get("settings/system.font_scale").unwrap(), "1.1");
        assert_eq!(device.get("settings/global.auto_time").unwrap(), "1");
        assert_eq!(device.get("settings/global.auto_time_zone").unwrap(), "1");
        assert_eq!(device.get("mock"), None);
        let offset: i64 = device.get("offset").unwrap().trim().parse().unwrap();
        assert!(offset.abs() <= CLOCK_TOLERANCE_S, "{offset}");
        // A cleanup with no mock location running, where `am stopservice` fails, still passes.
        let again = cleaner
            .stop_location(Platform::Android, "SER")
            .await
            .unwrap();
        assert_eq!(again.status, "done");
    }

    /// A PIN a session set is removed before anything else, even by a Node that restarted in
    /// between; one that cannot be removed fails the round and stays recorded (docs/adr/0055).
    #[cfg(unix)]
    #[tokio::test]
    async fn removes_the_screen_lock_a_session_set_and_fails_while_it_cannot() {
        use crate::device_config::fake::FakeAndroid;
        let dir = tempfile::tempdir().unwrap();
        let device = FakeAndroid::new(dir.path());
        let adb = device.adb.display().to_string();
        let path = dir.path().join("node.cleanup.json");
        let cleaner = Cleaner::new(adb.clone(), "x".into(), Vec::new(), path.clone());
        let config = crate::device_config::tests::android_config(
            &device.adb,
            crate::device_config::tests::granted(),
        )
        .with_screen_locks(cleaner.screen_locks());
        let mut command = command();
        command.command_type = xenon_proto::CommandType::DeviceConfigure;
        command.fencing_token = "7".into();
        command.params = object(json!({"screen_lock": {"pin": "424242"}}));
        let result = config
            .run(&command, Some(Platform::Android), &|| false, &|| None)
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        assert_eq!(device.get("pin").as_deref(), Some("424242"));

        // A restarted Node reads the record back from beside its state.
        let restarted = Cleaner::new(adb, "x".into(), Vec::new(), path);
        std::fs::write(device.store.join("refuse_clear"), "").unwrap();
        let (code, message) = restarted
            .restore_configuration(Platform::Android, "SER")
            .await
            .unwrap_err();
        assert_eq!(code, "cleanup_failed");
        assert!(
            message.contains("screen lock") && !message.contains("424242"),
            "{message}"
        );
        assert!(restarted.screen_locks().get("SER").is_some());

        std::fs::remove_file(device.store.join("refuse_clear")).unwrap();
        let steps = restarted
            .restore_configuration(Platform::Android, "SER")
            .await
            .unwrap();
        assert_eq!(steps[0].step, "clear_screen_lock");
        assert_eq!(steps[0].status, "done");
        assert_eq!(device.get("pin"), None);
        assert!(restarted.screen_locks().get("SER").is_none());
    }

    /// A phone that never had its language changed reports the build's locale; one with no zone
    /// recorded at all fails a cleanup after a session set one, rather than keep it.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_unset_locale_is_put_back_to_the_builds_and_an_unknown_zone_fails() {
        use crate::device_config::fake::FakeAndroid;
        let dir = tempfile::tempdir().unwrap();
        let device = FakeAndroid::new(dir.path());
        device.set("locale", "");
        device.set("ro_locale", "en-US");
        device.set("tz", "");
        let cleaner = Cleaner::new(
            device.adb.display().to_string(),
            "x".into(),
            Vec::new(),
            dir.path().join("node.cleanup.json"),
        );
        cleaner
            .remember_settings(Some(Platform::Android), "SER")
            .await;
        let recorded = cleaner.recorded_settings("SER").unwrap();
        assert_eq!(recorded[LOCALE].as_deref(), Some("en-US"));
        device.set("locale", "de-DE");
        device.set("tz", "Europe/Berlin");
        let error = cleaner
            .restore_settings("restore_settings", Platform::Android, "SER", &[])
            .await
            .unwrap_err();
        assert!(error.message.contains(TIME_ZONE), "{}", error.message);
        // The locale was put back before the zone stopped it.
        assert_eq!(device.get("locale").unwrap(), "en-US");
    }

    /// A settings file written before the locale, zone, clock and density were recorded still
    /// restores what it has, and ignores what it lacks.
    #[test]
    fn an_older_settings_record_compares_only_what_it_holds() {
        let wanted: Settings = [("system/font_scale".to_string(), Some("1".to_string()))].into();
        let now: Settings = [
            ("system/font_scale".to_string(), Some("1".to_string())),
            (TIME_ZONE.to_string(), Some("UTC".to_string())),
            (CLOCK_OFFSET.to_string(), Some("900".to_string())),
        ]
        .into();
        assert!(android_differences(&wanted, &now).is_empty());
        let mut later = wanted.clone();
        later.insert(CLOCK_OFFSET.into(), Some("3".into()));
        // A few seconds of drift is not a change; minutes are.
        let drifted: Settings = [
            ("system/font_scale".to_string(), Some("1".to_string())),
            (CLOCK_OFFSET.to_string(), Some("1".to_string())),
        ]
        .into();
        assert!(android_differences(&later, &drifted).is_empty());
        assert_eq!(
            android_differences(&later, &now),
            [CLOCK_OFFSET.to_string()]
        );
    }

    /// ADR-0049: the agent's VPN consent is put back to `default` whenever it reads `allow`, and
    /// `allow` itself is never put back, whatever was recorded at the grant.
    #[test]
    fn the_agents_vpn_consent_is_only_ever_taken_away() {
        let set =
            |v: &str| -> Settings { [(APPOP_AGENT_VPN.to_string(), Some(v.to_string()))].into() };
        assert_eq!(
            android_differences(&set("off"), &set("allow")),
            [APPOP_AGENT_VPN.to_string()]
        );
        assert_eq!(
            android_differences(&set(""), &set("allow")),
            [APPOP_AGENT_VPN.to_string()],
            "the agent was installed after the grant"
        );
        assert!(android_differences(&set("allow"), &set("off")).is_empty());
        assert!(android_differences(&set("off"), &set("off")).is_empty());
        assert!(settings_read_script().contains("appops get dev.xenon.agent ACTIVATE_VPN"));
    }

    fn command() -> Command {
        Command {
            command_id: "cleanup:1".into(),
            command_type: xenon_proto::CommandType::DeviceCleanup,
            device_udid: "SER".into(),
            fencing_token: "8".into(),
            deadline: "2999-01-01T00:00:00Z".into(),
            params: Map::new(),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleans_an_android_device_against_its_baseline() {
        let dir = std::env::temp_dir().join(format!("xenon-cleanup-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let adb = fake_adb(&dir);
        let _ = std::fs::remove_file(dir.join("raced"));
        // A viewer stream of this Node is open on the device through scrcpy_cleanlive.
        let _live = crate::scrcpy::LiveForward::register("localabstract:scrcpy_cleanlive");
        let baselines = dir.join("node.cleanup.json");
        std::fs::write(
            &baselines,
            r#"{"SER":["com.example.notes","dev.xenon.agent"]}"#,
        )
        .unwrap();
        let cleaner = Cleaner::new(
            adb.display().to_string(),
            "ideviceinstaller".into(),
            Vec::new(),
            baselines.clone(),
        );

        let result = cleaner
            .run(&command(), Some(Platform::Android), 1, Runners::none())
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        assert_eq!(body["uninstalled"], json!(["com.example.shop"]));
        assert_eq!(body["cleared"], json!(["com.example.notes"]));

        let calls = std::fs::read_to_string(dir.join("calls.log")).unwrap();
        assert!(calls.contains("-s SER uninstall com.example.shop"));
        assert!(calls.contains("-s SER shell pm clear com.example.notes"));
        assert!(
            !calls.contains("pm clear dev.xenon.agent"),
            "helpers are kept"
        );
        assert!(calls.contains("-s SER shell input keyevent KEYCODE_HOME"));
        assert!(calls.contains("-s SER forward --remove tcp:5000"));
        assert!(
            !calls.contains("tcp:5001"),
            "a live stream's forward is kept"
        );
        assert!(
            calls.contains("-s SER forward --remove tcp:5002"),
            "a scrcpy forward this Node does not hold is removed"
        );
        assert!(
            calls.contains("-s SER forward --remove tcp:5003"),
            "one whose removal failed because its own guard got there first does not fail the round"
        );
        assert!(
            !calls.contains("tcp:6000"),
            "another device's forward is not touched"
        );
        assert!(calls.contains("-s SER reverse --remove-all"));

        // The clean state is the new baseline, and it survives a restart.
        let again = Cleaner::new(adb.display().to_string(), "x".into(), Vec::new(), baselines);
        assert_eq!(
            again.baselines.lock().unwrap().get("SER"),
            Some(&set(&["com.example.notes", "dev.xenon.agent"]))
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// The whole round, as the Hub's `device.cleanup` runs it: a PIN a session set is removed
    /// first, and one that cannot be removed fails the round and stays recorded (docs/adr/0055).
    #[cfg(unix)]
    #[tokio::test]
    async fn a_cleanup_round_removes_the_sessions_screen_lock_or_fails() {
        let dir = tempfile::tempdir().unwrap();
        let adb = fake_adb(dir.path());
        let path = dir.path().join("node.cleanup.json");
        let cleaner = Cleaner::new(
            adb.display().to_string(),
            "x".into(),
            Vec::new(),
            path.clone(),
        );
        let pin = screen_lock::Pin::parse("5555").unwrap();
        cleaner.screen_locks().record("SER", &pin).unwrap();
        std::fs::write(dir.path().join("pin"), "5555").unwrap();
        std::fs::write(dir.path().join("refuse_clear"), "").unwrap();

        let failed = cleaner
            .run(&command(), Some(Platform::Android), 0, Runners::none())
            .await;
        let error = failed.error.expect("the round fails");
        assert!(error.message.contains("screen lock"), "{}", error.message);
        assert!(!error.message.contains("5555"), "{}", error.message);
        assert_eq!(cleaner.screen_locks().get("SER"), Some(pin));
        // Nothing after it ran: the device is not handed on half clean.
        let calls = std::fs::read_to_string(dir.path().join("calls.log")).unwrap();
        assert!(!calls.contains("KEYCODE_HOME"));

        std::fs::remove_file(dir.path().join("refuse_clear")).unwrap();
        let cleaned = cleaner
            .run(&command(), Some(Platform::Android), 0, Runners::none())
            .await;
        assert_eq!(
            cleaned.status,
            xenon_proto::CommandStatus::Ok,
            "{cleaned:?}"
        );
        let steps = cleaned.result.unwrap()["steps"].clone();
        assert_eq!(steps[1]["step"], "clear_screen_lock", "{steps}");
        assert_eq!(steps[1]["status"], "done");
        assert!(!dir.path().join("pin").exists());
        assert_eq!(cleaner.screen_locks().get("SER"), None);
    }

    /// Nothing tells the Node that a test copied text, so every round clears the clipboard; one
    /// that cannot be cleared fails the round.
    #[cfg(unix)]
    #[tokio::test]
    async fn every_android_cleanup_clears_the_clipboard_or_fails() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        for (failures, wipes, cleaned) in [(0, 1, true), (1, 2, true), (2, 2, false)] {
            let dir = tempfile::tempdir().unwrap();
            let asked = Arc::new(AtomicUsize::new(0));
            let count = asked.clone();
            let cleaner = Cleaner::new(
                fake_adb(dir.path()).display().to_string(),
                "x".into(),
                Vec::new(),
                dir.path().join("node.cleanup.json"),
            )
            .with_clipboard_wipe(Arc::new(move |_adb, _udid| {
                let n = count.fetch_add(1, Ordering::SeqCst);
                Box::pin(async move {
                    anyhow::ensure!(n >= failures, "the clipboard was not overwritten");
                    Ok(Cleared::WhileLocked)
                })
            }));
            let result = cleaner
                .run(&command(), Some(Platform::Android), 0, Runners::none())
                .await;
            assert_eq!(asked.load(Ordering::SeqCst), wipes);
            if cleaned {
                let body = result.result.unwrap();
                let cleared = step(&body, "clear_clipboard");
                assert_eq!(cleared["status"], "done");
                assert!(cleared["detail"].as_str().unwrap().contains("locked"));
            } else {
                let error = result.error.unwrap();
                assert_eq!(error.code, "cleanup_failed");
                assert!(error.message.contains("clipboard"), "{error:?}");
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_hanging_tool_does_not_hold_up_recording_a_baseline() {
        let dir = std::env::temp_dir().join(format!("xenon-baseline-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let adb = dir.join("adb");
        crate::test_support::write_script(&adb, "#!/bin/sh\nsleep 30\n");
        let mut cleaner = Cleaner::new(
            adb.display().to_string(),
            "ideviceinstaller".into(),
            Vec::new(),
            dir.join("node.cleanup.json"),
        );
        cleaner.baseline_timeout = Duration::from_millis(200);
        let started = std::time::Instant::now();
        cleaner
            .remember_baseline(Some(Platform::Android), "SER")
            .await;
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(cleaner.baselines.lock().unwrap().get("SER").is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// An `ideviceinstaller` for listing an iPhone's apps, steered by files in `dir`: `hang`
    /// makes the next `list --user` hang (once), `hang-always` every one; `gone` makes the next
    /// one answer as a current ideviceinstaller does with no such device on usbmuxd (once);
    /// `old` makes it one before 1.1.2 (usage text for the subcommand, the old format for `-l`);
    /// `busy` fails every call with an error that is neither; otherwise it is a current one,
    /// which answers `-l` with usage text.
    #[cfg(unix)]
    fn listing_ideviceinstaller(dir: &Path) -> String {
        let script = format!(
            r#"#!/bin/sh
echo "$@" >> "{dir}/calls.log"
[ -f "{dir}/busy" ] && {{ echo 'ERROR: instproxy_browse returnd an invalid plist!'; exit 1; }}
case "$*" in
  *"list --user"*)
    [ -f "{dir}/hang-always" ] && exec sleep 30
    [ -f "{dir}/hang" ] && {{ rm "{dir}/hang"; exec sleep 30; }}
    [ -f "{dir}/gone" ] && {{ rm "{dir}/gone"; echo 'No device found with udid SER.'; exit 1; }}
    [ -f "{dir}/old" ] && {{ echo "ideviceinstaller: unrecognized option '--user'"; echo 'Usage: ideviceinstaller OPTIONS'; exit 2; }}
    echo 'CFBundleIdentifier, CFBundleShortVersionString, CFBundleDisplayName'
    echo 'com.example.shop, "3.0", "Shop"' ;;
  *" -l"*)
    [ -f "{dir}/old" ] && {{ echo 'Total: 1 apps'; echo 'com.example.shop - Shop 3.0'; exit 0; }}
    echo 'ideviceinstaller: invalid option -- l'; echo 'Usage: ideviceinstaller OPTIONS'; exit 1 ;;
esac
"#,
            dir = dir.display(),
        );
        let path = dir.join("ideviceinstaller");
        crate::test_support::write_script(&path, &script);
        path.display().to_string()
    }

    #[cfg(unix)]
    fn listing_calls(dir: &Path) -> Vec<String> {
        std::fs::read_to_string(dir.join("calls.log"))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    /// Every call that must answer gets this, so a slow shell on a busy machine is never taken
    /// for a hang; a hanging fake sleeps 30 s, far past `HANG_LIMIT`.
    #[cfg(unix)]
    const ANSWER_LIMIT: Duration = Duration::from_secs(10);
    #[cfg(unix)]
    const HANG_LIMIT: Duration = Duration::from_millis(300);
    /// A first try that may hang, then a retry that must answer.
    #[cfg(unix)]
    const HANG_THEN_ANSWER: ListLimits = ListLimits {
        first: HANG_LIMIT,
        retry: Some(ANSWER_LIMIT),
        pause: Duration::from_millis(10),
    };
    #[cfg(unix)]
    const ANSWERS: ListLimits = ListLimits {
        first: ANSWER_LIMIT,
        ..HANG_THEN_ANSWER
    };

    #[cfg(unix)]
    #[tokio::test]
    async fn a_listing_that_hangs_is_tried_once_more_and_never_in_the_flag_form() {
        let dir = tempfile::tempdir().unwrap();
        let tool = listing_ideviceinstaller(dir.path());
        std::fs::write(dir.path().join("hang"), "").unwrap();
        let out = list_ios_apps(&tool, "SER", HANG_THEN_ANSWER).await.unwrap();
        assert_eq!(
            parse_ios_apps(&out),
            BTreeSet::from(["com.example.shop".to_string()])
        );
        assert_eq!(
            listing_calls(dir.path()),
            ["-u SER list --user", "-u SER list --user"]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_listing_that_hangs_twice_fails_as_a_timeout_naming_both_tries() {
        let dir = tempfile::tempdir().unwrap();
        let tool = listing_ideviceinstaller(dir.path());
        std::fs::write(dir.path().join("hang-always"), "").unwrap();
        let both_hang = ListLimits {
            retry: Some(Duration::from_secs(1)),
            ..HANG_THEN_ANSWER
        };
        let error = list_ios_apps(&tool, "SER", both_hang).await.unwrap_err();
        assert_eq!(error.code, "cleanup_failed");
        assert!(error.timed_out);
        assert!(
            error
                .message
                .contains("list --user timed out; tried again: ")
                && error.message.ends_with("list --user timed out"),
            "{}",
            error.message
        );
        assert!(
            !error.message.contains("invalid option"),
            "{}",
            error.message
        );
        assert_eq!(
            listing_calls(dir.path()),
            ["-u SER list --user", "-u SER list --user"]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_old_ideviceinstaller_is_listed_with_the_flag_form() {
        let dir = tempfile::tempdir().unwrap();
        let tool = listing_ideviceinstaller(dir.path());
        std::fs::write(dir.path().join("old"), "").unwrap();
        let out = list_ios_apps(&tool, "SER", ANSWERS).await.unwrap();
        assert_eq!(
            parse_ios_apps(&out),
            BTreeSet::from(["com.example.shop".to_string()])
        );
        assert_eq!(
            listing_calls(dir.path()),
            ["-u SER list --user", "-u SER -l"]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_listing_that_finds_no_device_is_tried_once_more_and_never_in_the_flag_form() {
        let dir = tempfile::tempdir().unwrap();
        let tool = listing_ideviceinstaller(dir.path());
        std::fs::write(dir.path().join("gone"), "").unwrap();
        let out = list_ios_apps(&tool, "SER", ANSWERS).await.unwrap();
        assert_eq!(
            parse_ios_apps(&out),
            BTreeSet::from(["com.example.shop".to_string()])
        );
        assert_eq!(
            listing_calls(dir.path()),
            ["-u SER list --user", "-u SER list --user"]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_listing_that_verifies_the_uninstalls_is_tried_only_once() {
        assert!(IOS_VERIFY_LIMITS.retry.is_none());
        let dir = tempfile::tempdir().unwrap();
        let tool = listing_ideviceinstaller(dir.path());
        std::fs::write(dir.path().join("gone"), "").unwrap();
        let verify = ListLimits {
            retry: IOS_VERIFY_LIMITS.retry,
            ..ANSWERS
        };
        let error = list_ios_apps(&tool, "SER", verify).await.unwrap_err();
        assert!(
            error.message.contains("No device found") && !error.message.contains("tried again"),
            "{}",
            error.message
        );
        assert_eq!(listing_calls(dir.path()), ["-u SER list --user"]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failure_that_is_neither_usage_text_nor_a_missing_device_is_reported_as_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let tool = listing_ideviceinstaller(dir.path());
        std::fs::write(dir.path().join("busy"), "").unwrap();
        let error = list_ios_apps(&tool, "SER", ANSWERS).await.unwrap_err();
        assert_eq!(error.code, "cleanup_failed");
        assert!(
            error
                .message
                .contains("list --user failed: ERROR: instproxy_browse"),
            "{}",
            error.message
        );
        assert_eq!(listing_calls(dir.path()), ["-u SER list --user"]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn when_both_forms_fail_the_failure_names_both() {
        let dir = tempfile::tempdir().unwrap();
        let program = listing_ideviceinstaller(dir.path());
        std::fs::write(dir.path().join("old"), "").unwrap();
        let first = tool(&program, &["-u", "SER", "list", "--user"], ANSWER_LIMIT).await;
        // The flag form then fails too.
        std::fs::write(dir.path().join("busy"), "").unwrap();
        let error = or_flag_form(first, tool(&program, &["-u", "SER", "-l"], ANSWER_LIMIT))
            .await
            .unwrap_err();
        assert!(
            error.message.contains("unrecognized option '--user'")
                && error.message.contains("; then ")
                && error.message.contains("-l failed: ERROR: instproxy_browse"),
            "{}",
            error.message
        );
    }

    #[test]
    fn only_usage_text_from_the_tool_itself_asks_for_the_flag_form() {
        let usage = || Failure {
            output: "ideviceinstaller: invalid option -- l\nUsage: ideviceinstaller OPTIONS".into(),
            ..failed("ideviceinstaller -u SER list --user failed: ...")
        };
        assert!(knows_only_flags(&usage()));
        assert!(!knows_only_flags(&Failure {
            timed_out: true,
            ..usage()
        }));
        assert!(!knows_only_flags(&Failure {
            code: "cleanup_tool_missing",
            ..usage()
        }));
        // An app id or path in the message is not the tool's answer.
        assert!(!knows_only_flags(&Failure {
            output: "ERROR: Could not connect to lockdownd: -8".into(),
            ..failed("ideviceinstaller -u SER uninstall com.acme.Usage failed: ERROR")
        }));
        // An ordinary uninstall failure is not usage, though apps.rs's wider check says so.
        assert!(!knows_only_flags(&Failure {
            output: "ERROR: Unknown error".into(),
            ..failed("ideviceinstaller -u SER uninstall com.acme.app failed: ERROR")
        }));
        assert!(knows_only_flags(&Failure {
            output: "ideviceinstaller: unrecognized option '--user'".into(),
            ..failed("ideviceinstaller -u SER list --user failed: ...")
        }));
    }

    #[test]
    fn only_a_missing_device_or_its_services_count_as_the_device_gone() {
        let answered = |output: &str| Failure {
            output: output.into(),
            ..failed("ideviceinstaller -u SER list --user failed: ...")
        };
        for gone in [
            "No device found with udid SER.",
            "No device found.",
            "Could not connect to lockdownd: Muxer error (-8). Exiting.",
            "Could not start com.apple.mobile.installation_proxy: -3",
            "Could not connect to installation_proxy!",
        ] {
            assert!(device_gone(&answered(gone)), "{gone}");
        }
        for other in [
            "ERROR: instproxy_browse returnd an invalid plist!",
            "Usage: ideviceinstaller OPTIONS",
            "",
        ] {
            assert!(!device_gone(&answered(other)), "{other}");
        }
        assert!(!device_gone(&Failure {
            timed_out: true,
            ..answered("No device found.")
        }));
    }

    #[tokio::test]
    async fn reports_a_missing_tool_distinctly() {
        let cleaner = Cleaner::new(
            "/nonexistent/adb".into(),
            "/nonexistent/ideviceinstaller".into(),
            Vec::new(),
            std::env::temp_dir().join("xenon-cleanup-unused.json"),
        );
        let ios = cleaner
            .run(&command(), Some(Platform::Ios), 0, Runners::none())
            .await;
        assert_eq!(ios.error.unwrap().code, "cleanup_tool_missing");
        let android = cleaner
            .run(&command(), Some(Platform::Android), 0, Runners::none())
            .await;
        assert_eq!(android.error.unwrap().code, "device_unreachable");
        let gone = cleaner.run(&command(), None, 0, Runners::none()).await;
        assert_eq!(gone.error.unwrap().code, "device_unreachable");
    }

    /// What a fake iPhone was asked to do, in order.
    type Calls = Arc<Mutex<Vec<String>>>;

    /// A fake iPhone: its accessibility switches, and containers that can be wiped unless the
    /// app is `stuck`.
    struct FakePhone {
        calls: Calls,
        settings: Arc<Mutex<Settings>>,
        stuck: Option<&'static str>,
        /// How many more wipes find data that iOS wrote back.
        comes_back: Mutex<usize>,
    }

    impl IosDevice for FakePhone {
        fn settings<'a>(&'a self, _udid: &'a str) -> BoxFuture<'a, Result<Settings>> {
            Box::pin(async move { Ok(self.settings.lock().unwrap().clone()) })
        }

        fn set_setting<'a>(
            &'a self,
            _udid: &'a str,
            key: &'a str,
            value: &'a str,
        ) -> BoxFuture<'a, Result<()>> {
            Box::pin(async move {
                self.calls
                    .lock()
                    .unwrap()
                    .push(format!("set {key}={value}"));
                self.settings
                    .lock()
                    .unwrap()
                    .insert(key.to_string(), Some(value.to_string()));
                Ok(())
            })
        }

        fn wipe_container<'a>(
            &'a self,
            _udid: &'a str,
            bundle_id: &'a str,
        ) -> BoxFuture<'a, Result<bool>> {
            Box::pin(async move {
                let mut calls = self.calls.lock().unwrap();
                if self.stuck == Some(bundle_id) {
                    anyhow::bail!("still in the container: /Documents/a");
                }
                let mut comes_back = self.comes_back.lock().unwrap();
                let first = !calls.contains(&format!("wipe {bundle_id}"));
                if first || *comes_back > 0 {
                    if !first {
                        *comes_back -= 1;
                    }
                    calls.push(format!("wipe {bundle_id}"));
                    return Ok(true);
                }
                Ok(false)
            })
        }
    }

    struct FakeRunner(Calls, Shown);

    impl Runner for FakeRunner {
        fn home(&self) -> BoxFuture<'_, Result<()>> {
            Box::pin(async move {
                self.0.lock().unwrap().push("home".into());
                Ok(())
            })
        }

        fn terminate<'a>(&'a self, bundle_id: &'a str) -> BoxFuture<'a, Result<()>> {
            Box::pin(async move {
                self.0.lock().unwrap().push(format!("stop {bundle_id}"));
                Ok(())
            })
        }

        fn set_orientation(&self, to: Orientation) -> BoxFuture<'_, Result<Shown>> {
            Box::pin(async move {
                self.0
                    .lock()
                    .unwrap()
                    .push(format!("rotate {}", to.as_str()));
                Ok(self.1)
            })
        }
    }

    /// A way to start a `FakeRunner`, as the stream manager offers one for a cleanup.
    fn startable(calls: &Calls) -> Runners {
        startable_showing(calls, Shown::Portrait)
    }

    /// As `startable`, with the orientation the runner reads back after a rotation.
    fn startable_showing(calls: &Calls, shown: Shown) -> Runners {
        let calls = calls.clone();
        Runners::new(
            None,
            Some(Box::pin(async move {
                calls.lock().unwrap().push("runner started".into());
                let stopping = calls.clone();
                Ok(Started {
                    runner: Arc::new(FakeRunner(calls, shown)) as Arc<dyn Runner>,
                    stop: Box::pin(async move {
                        stopping.lock().unwrap().push("runner stopped".into());
                    }),
                })
            })),
        )
    }

    /// A fake ideviceinstaller for an iPhone whose baseline holds a development-signed app
    /// (com.corp.beta), an ad-hoc build (com.corp.adhoc), a store app and Xenon's runner, and on
    /// which the session installed com.example.shop. An app is listed until it is uninstalled
    /// (a `gone.<id>` file) and again once a file holding its id is installed; installs fail
    /// while `install-fails` exists.
    #[cfg(unix)]
    fn fake_ideviceinstaller(dir: &Path) -> PathBuf {
        let entry = |id: &str, dev: bool, signer: &str| {
            format!(
                "<dict><key>CFBundleIdentifier</key><string>{id}</string>\
                 <key>CFBundleShortVersionString</key><string>3.0</string>\
                 <key>CFBundleVersion</key><string>30</string>\
                 <key>SignerIdentity</key><string>{signer}</string><key>Entitlements</key>\
                 <dict><key>get-task-allow</key><{dev}/></dict></dict>"
            )
        };
        let dev = "Apple Development: someone (ABCDE12345)";
        let xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><array>{}{}{}{}{}</array></plist>",
            entry("com.corp.beta", true, dev),
            entry("com.corp.adhoc", false, "iPhone Distribution: Corp Ltd (ABCDE12345)"),
            entry("com.store.maps", false, STORE_SIGNER),
            entry("dev.xenon.InputAgent.xctrunner", true, dev),
            entry("com.example.shop", true, dev),
        );
        std::fs::write(dir.join("apps.xml"), xml).unwrap();
        let script = format!(
            r#"#!/bin/sh
echo "$@" >> "{dir}/calls.log"
case "$*" in
  *--xml*) cat "{dir}/apps.xml" ;;
  *"list --user"*)
    echo 'CFBundleIdentifier, CFBundleShortVersionString, CFBundleDisplayName'
    for id in com.corp.beta com.corp.adhoc com.store.maps dev.xenon.InputAgent.xctrunner com.example.shop; do
      [ -f "{dir}/gone.$id" ] || echo "$id, \"3.0\", \"App\""
    done ;;
  *" uninstall "*) touch "{dir}/gone.$4"; echo 'Uninstall: Complete' ;;
  *" install "*)
    if [ -f "{dir}/install-fails" ]; then echo 'ERROR: Install failed. Got error "ApplicationVerificationFailed"'; exit 0; fi
    rm -f "{dir}/gone.$(cat "$4")"; echo 'Install: Complete' ;;
esac
"#,
            dir = dir.display(),
        );
        let path = dir.join("ideviceinstaller");
        crate::test_support::write_script(&path, &script);
        path
    }

    /// The Hub's app library standing in: it holds builds of the ids in `has`, and a build is
    /// a file with the app's id in it (what the fake ideviceinstaller installs).
    struct FakeLibrary {
        calls: Calls,
        has: Vec<&'static str>,
        dir: PathBuf,
    }

    impl BuildSource for FakeLibrary {
        fn fetch<'a>(
            &'a self,
            command_id: &'a str,
            _udid: &'a str,
            app: &'a Installed,
        ) -> BoxFuture<'a, Result<Fetched>> {
            Box::pin(async move {
                self.calls.lock().unwrap().push(format!(
                    "fetch {} {} {} for {command_id}",
                    app.package_id,
                    app.version.as_deref().unwrap_or("-"),
                    app.build_number.as_deref().unwrap_or("-"),
                ));
                if !self.has.contains(&app.package_id.as_str()) {
                    return Ok(Fetched::None("no build with that version".into()));
                }
                let path = self.dir.join(format!("{}.ipa", app.package_id));
                std::fs::write(&path, &app.package_id).unwrap();
                Ok(Fetched::Build(crate::apps::TempFile::new(path)))
            })
        }
    }

    /// A `device.cleanup` from a Hub that offers builds to reinstall.
    fn offering() -> Command {
        let mut command = command();
        command.params.insert("reinstall".into(), json!(true));
        command
    }

    fn library(dir: &Path, calls: &Calls, has: &[&'static str]) -> Arc<dyn BuildSource> {
        Arc::new(FakeLibrary {
            calls: calls.clone(),
            has: has.to_vec(),
            dir: dir.to_path_buf(),
        })
    }

    /// A cleaner for the fake iPhone "SER", its baseline recorded, and the phone's call log.
    #[cfg(unix)]
    fn ios_cleaner(
        dir: &Path,
        stuck: Option<&'static str>,
    ) -> (Cleaner, Calls, Arc<Mutex<Settings>>) {
        let baselines = dir.join("node.cleanup.json");
        std::fs::write(
            &baselines,
            r#"{"SER":["com.corp.adhoc","com.corp.beta","com.store.maps","dev.xenon.InputAgent.xctrunner"]}"#,
        )
        .unwrap();
        let mut cleaner = Cleaner::new(
            "/nonexistent/adb".into(),
            fake_ideviceinstaller(dir).display().to_string(),
            Vec::new(),
            baselines,
        );
        let calls = Calls::default();
        let settings: Settings = crate::ios_device::IOS_SETTINGS
            .iter()
            .map(|key| (key.to_string(), Some("0".to_string())))
            .collect();
        let settings = Arc::new(Mutex::new(settings));
        cleaner.ios = Box::new(FakePhone {
            calls: calls.clone(),
            settings: settings.clone(),
            stuck,
            comes_back: Mutex::new(0),
        });
        cleaner.ios_settle = Duration::from_millis(40);
        (cleaner, calls, settings)
    }

    fn step<'a>(body: &'a Map<String, Value>, name: &str) -> &'a Value {
        body["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["step"] == name)
            .unwrap_or_else(|| panic!("no {name} step"))
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleans_an_iphone_stopping_each_app_before_wiping_it() {
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, settings) = ios_cleaner(dir.path(), None);
        cleaner.remember_settings(Some(Platform::Ios), "SER").await;
        // The session turns two switches on.
        for key in ["VoiceOverTouchEnabledByiTunes", "ZoomTouchEnabledByiTunes"] {
            settings
                .lock()
                .unwrap()
                .insert(key.into(), Some("1".into()));
        }

        let result = cleaner
            .run(&command(), Some(Platform::Ios), 0, startable(&calls))
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        assert_eq!(body["uninstalled"], json!(["com.example.shop"]));
        assert_eq!(body["cleared"], json!(["com.corp.beta"]));
        let clear = step(&body, "clear_app_data");
        assert_eq!(clear["status"], "done");
        assert!(
            clear["detail"]
                .as_str()
                .unwrap()
                .contains("2 app(s) keep their data"),
            "{clear}"
        );
        assert_eq!(step(&body, "restore_settings")["status"], "done");
        assert_eq!(step(&body, "home")["status"], "done");
        assert_eq!(
            *calls.lock().unwrap(),
            [
                "runner started",
                "stop com.corp.beta",
                "wipe com.corp.beta",
                "set VoiceOverTouchEnabledByiTunes=0",
                "set ZoomTouchEnabledByiTunes=0",
                "home",
                "rotate portrait",
                "runner stopped",
            ],
            "the runner and the store app are never stopped or wiped"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn puts_every_iphone_back_to_portrait() {
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, _) = ios_cleaner(dir.path(), None);
        // Nothing in this lease asked for a rotation: the phone may still have been turned.
        let running = Runners::new(
            Some(Arc::new(FakeRunner(calls.clone(), Shown::Portrait))),
            None,
        );
        let result = cleaner
            .run(&command(), Some(Platform::Ios), 0, running)
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        assert_eq!(step(&body, "orientation")["status"], "done");
        assert!(calls
            .lock()
            .unwrap()
            .contains(&"rotate portrait".to_string()));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn starts_a_runner_to_put_an_iphone_back_when_none_is_running() {
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, _) = ios_cleaner(dir.path(), None);
        // Every app was there before the lease, so none is uninstalled or cleared: nothing but
        // the home and orientation steps needs the runner.
        every_app_was_there(&cleaner, "SER");
        let result = cleaner
            .run(&command(), Some(Platform::Ios), 0, startable(&calls))
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        assert_eq!(step(&body, "orientation")["status"], "done");
        let calls = calls.lock().unwrap();
        let at = |c: &str| {
            calls
                .iter()
                .position(|x| x == c)
                .unwrap_or_else(|| panic!("{c}: {calls:?}"))
        };
        assert!(at("runner started") < at("home"));
        assert!(
            at("home") < at("rotate portrait"),
            "Home first: a landscape-only app in front would refuse to turn"
        );
        assert!(at("rotate portrait") < at("runner stopped"));
        assert_eq!(step(&body, "home")["status"], "done");
    }

    /// The baseline holds every app but the session's own and the dev-signed beta, so the
    /// cleanup has nothing to uninstall or clear (the Cleaner reads its file only when built).
    fn every_app_was_there(cleaner: &Cleaner, udid: &str) {
        cleaner.baselines.lock().unwrap().insert(
            udid.to_string(),
            [
                "com.corp.adhoc",
                "com.store.maps",
                "dev.xenon.InputAgent.xctrunner",
            ]
            .into_iter()
            .map(String::from)
            .collect(),
        );
    }

    /// A runner whose rotation fails or never answers.
    struct BrokenRotation(bool);

    impl Runner for BrokenRotation {
        fn home(&self) -> BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }
        fn terminate<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<()>> {
            Box::pin(async { Ok(()) })
        }
        fn set_orientation(&self, _: Orientation) -> BoxFuture<'_, Result<Shown>> {
            let hang = self.0;
            Box::pin(async move {
                if hang {
                    std::future::pending::<()>().await;
                }
                anyhow::bail!("the runner refused")
            })
        }
    }

    fn running_runner(runner: impl Runner + 'static) -> Runners {
        Runners::new(Some(Arc::new(runner)), None)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fails_the_cleanup_when_turning_the_iphone_back_errors() {
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, _, _) = ios_cleaner(dir.path(), None);
        let result = cleaner
            .run(
                &command(),
                Some(Platform::Ios),
                0,
                running_runner(BrokenRotation(false)),
            )
            .await;
        let error = result.error.unwrap();
        assert_eq!(error.code, "cleanup_failed");
        assert!(error.message.contains("the runner refused"), "{error:?}");
    }

    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn fails_the_cleanup_when_turning_the_iphone_back_times_out() {
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, _, _) = ios_cleaner(dir.path(), None);
        let result = cleaner
            .run(
                &command(),
                Some(Platform::Ios),
                0,
                running_runner(BrokenRotation(true)),
            )
            .await;
        let error = result.error.unwrap();
        assert_eq!(error.code, "cleanup_failed");
        assert!(error.message.contains("timed out"), "{error:?}");
    }

    /// A start that fails, as a runner whose xctestrun cannot run does.
    fn unstartable() -> Runners {
        Runners::new(
            None,
            Some(Box::pin(async { anyhow::bail!("xcodebuild exited 65") })),
        )
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn skips_home_and_orientation_when_the_runner_cannot_start() {
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, _, _) = ios_cleaner(dir.path(), None);
        // Nothing needs the runner but the home and orientation steps.
        every_app_was_there(&cleaner, "SER");
        let result = cleaner
            .run(&command(), Some(Platform::Ios), 0, unstartable())
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        for name in ["home", "orientation"] {
            let s = step(&body, name);
            assert_eq!(s["status"], "skipped", "{name}: {s}");
            let detail = s["detail"].as_str().unwrap();
            assert!(
                detail.contains("input runner did not start"),
                "{name}: {detail}"
            );
            assert!(detail.contains("xcodebuild exited 65"), "{name}: {detail}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn leaves_an_ipad_in_whatever_orientation_it_is_in() {
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, _) = ios_cleaner(dir.path(), None);
        crate::ios::mark_ipad_for_test("IPAD-ROT");
        every_app_was_there(&cleaner, "IPAD-ROT");
        let mut cmd = command();
        cmd.device_udid = "IPAD-ROT".into();
        let result = cleaner
            .run(&cmd, Some(Platform::Ios), 0, startable(&calls))
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        assert!(
            body["steps"]
                .as_array()
                .unwrap()
                .iter()
                .all(|s| s["step"] != "orientation"),
            "{body:?}"
        );
        assert!(!calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.starts_with("rotate")));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fails_the_cleanup_when_the_iphone_stays_landscape() {
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, _) = ios_cleaner(dir.path(), None);
        let result = cleaner
            .run(
                &command(),
                Some(Platform::Ios),
                0,
                startable_showing(&calls, Shown::Landscape),
            )
            .await;
        let error = result.error.unwrap();
        assert_eq!(error.code, "cleanup_failed");
        assert!(error.message.contains("landscape"), "{error:?}");
        assert_eq!(
            calls.lock().unwrap().last().map(String::as_str),
            Some("runner stopped"),
            "a runner started for the cleanup does not outlive a failure"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn skips_putting_an_iphone_back_when_no_runner_is_configured() {
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, _, _) = ios_cleaner(dir.path(), None);
        let result = cleaner
            .run(&command(), Some(Platform::Ios), 0, Runners::none())
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        let orientation = step(&body, "orientation");
        assert_eq!(orientation["status"], "skipped");
        assert!(orientation["detail"]
            .as_str()
            .unwrap()
            .contains("XENON_IOS_INPUT_XCTESTRUN"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn notes_when_the_iphone_could_not_be_read_back() {
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, _) = ios_cleaner(dir.path(), None);
        let result = cleaner
            .run(
                &command(),
                Some(Platform::Ios),
                0,
                startable_showing(&calls, Shown::Unknown),
            )
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        let orientation = step(&body, "orientation");
        assert_eq!(orientation["status"], "done");
        assert_eq!(orientation["detail"], "not read back");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ios_data_written_back_after_the_app_stopped_is_wiped_again() {
        let dir = tempfile::tempdir().unwrap();
        let (mut cleaner, calls, settings) = ios_cleaner(dir.path(), None);
        cleaner.ios = Box::new(FakePhone {
            calls: calls.clone(),
            settings,
            stuck: None,
            comes_back: Mutex::new(2),
        });
        let result = cleaner
            .run(&command(), Some(Platform::Ios), 0, startable(&calls))
            .await;
        assert_eq!(result.result.unwrap()["cleared"], json!(["com.corp.beta"]));
        let wipes = calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| *c == "wipe com.corp.beta")
            .count();
        assert_eq!(
            wipes, 3,
            "the first wipe, and one for each time data came back"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn without_an_input_runner_ios_app_data_is_left_and_the_step_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, _) = ios_cleaner(dir.path(), None);
        let result = cleaner
            .run(&command(), Some(Platform::Ios), 0, Runners::none())
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        assert_eq!(body["cleared"], json!([]));
        let clear = step(&body, "clear_app_data");
        assert_eq!(clear["status"], "skipped");
        assert!(clear["detail"].as_str().unwrap().contains("input runner"));
        // No settings were recorded at a grant either.
        assert_eq!(step(&body, "restore_settings")["status"], "skipped");
        assert!(calls.lock().unwrap().is_empty(), "nothing was wiped");

        // A runner a stream already runs is used, and left running.
        let running = Runners::new(
            Some(Arc::new(FakeRunner(calls.clone(), Shown::Portrait))),
            None,
        );
        let result = cleaner
            .run(&command(), Some(Platform::Ios), 0, running)
            .await;
        assert_eq!(result.result.unwrap()["cleared"], json!(["com.corp.beta"]));
        assert_eq!(
            *calls.lock().unwrap(),
            [
                "stop com.corp.beta",
                "wipe com.corp.beta",
                "home",
                "rotate portrait"
            ]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_iphone_that_cannot_be_cleared_fails_its_cleanup() {
        // The app's data will not go.
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, _) = ios_cleaner(dir.path(), Some("com.corp.beta"));
        let result = cleaner
            .run(&command(), Some(Platform::Ios), 0, startable(&calls))
            .await;
        let error = result.error.unwrap();
        assert_eq!(error.code, "cleanup_failed");
        assert!(
            error.message.contains("clearing com.corp.beta"),
            "{error:?}"
        );
        assert_eq!(
            calls.lock().unwrap().last().map(String::as_str),
            Some("runner stopped"),
            "a runner started for the cleanup does not outlive it"
        );

        // The runner is configured and will not start (a locked phone, an expired profile).
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, _) = ios_cleaner(dir.path(), None);
        let broken = Runners::new(
            None,
            Some(Box::pin(async { anyhow::bail!("xcodebuild exited") })),
        );
        let result = cleaner
            .run(&command(), Some(Platform::Ios), 0, broken)
            .await;
        let error = result.error.unwrap();
        assert_eq!(error.code, "cleanup_failed");
        assert!(
            error.message.contains("input runner did not start"),
            "{error:?}"
        );
        assert!(calls.lock().unwrap().is_empty(), "nothing was wiped");

        // A setting that does not take is a failure too.
        struct Deaf(FakePhone);
        impl IosDevice for Deaf {
            fn settings<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Result<Settings>> {
                self.0.settings(udid)
            }
            fn set_setting<'a>(
                &'a self,
                _: &'a str,
                _: &'a str,
                _: &'a str,
            ) -> BoxFuture<'a, Result<()>> {
                Box::pin(async { Ok(()) })
            }
            fn wipe_container<'a>(
                &'a self,
                udid: &'a str,
                bundle_id: &'a str,
            ) -> BoxFuture<'a, Result<bool>> {
                self.0.wipe_container(udid, bundle_id)
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let (mut cleaner, calls, settings) = ios_cleaner(dir.path(), None);
        cleaner.ios = Box::new(Deaf(FakePhone {
            calls: calls.clone(),
            settings: settings.clone(),
            stuck: None,
            comes_back: Mutex::new(0),
        }));
        cleaner.remember_settings(Some(Platform::Ios), "SER").await;
        settings
            .lock()
            .unwrap()
            .insert("InvertDisplayEnabledByiTunes".into(), Some("1".into()));
        let result = cleaner
            .run(&command(), Some(Platform::Ios), 0, startable(&calls))
            .await;
        let error = result.error.unwrap();
        assert_eq!(
            error.message,
            "settings not restored: InvertDisplayEnabledByiTunes"
        );
    }

    /// A phone whose cable was pulled: usbmuxd no longer lists it.
    struct Unplugged(FakePhone);
    impl IosDevice for Unplugged {
        fn settings<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Result<Settings>> {
            self.0.settings(udid)
        }
        fn set_setting<'a>(
            &'a self,
            udid: &'a str,
            key: &'a str,
            value: &'a str,
        ) -> BoxFuture<'a, Result<()>> {
            self.0.set_setting(udid, key, value)
        }
        fn wipe_container<'a>(&'a self, _: &'a str, _: &'a str) -> BoxFuture<'a, Result<bool>> {
            Box::pin(async { anyhow::bail!("usbmuxd does not list the device") })
        }
        fn attached<'a>(&'a self, _: &'a str) -> BoxFuture<'a, bool> {
            Box::pin(async { false })
        }
    }

    /// Pulled at any step, not only while its apps are listed.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_iphone_unplugged_during_its_cleanup_is_unreachable_not_failed() {
        let dir = tempfile::tempdir().unwrap();
        let (mut cleaner, calls, settings) = ios_cleaner(dir.path(), None);
        cleaner.ios = Box::new(Unplugged(FakePhone {
            calls: calls.clone(),
            settings,
            stuck: None,
            comes_back: Mutex::new(0),
        }));
        let result = cleaner
            .run(&command(), Some(Platform::Ios), 0, startable(&calls))
            .await;
        let error = result.error.unwrap();
        assert_eq!(error.code, "device_unreachable", "{error:?}");
        assert!(error.message.contains("usbmuxd"), "{error:?}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_android_phone_unplugged_during_its_cleanup_is_unreachable_not_failed() {
        let dir = tempfile::tempdir().unwrap();
        let adb = dir.path().join("adb");
        // There for the first question, gone at the next.
        crate::test_support::write_script(
            &adb,
            &format!(
                r#"#!/bin/sh
case "$*" in *get-state*) [ -f "{0}/out" ] || {{ touch "{0}/out"; echo device; exit; }} ;; esac
echo "adb: device 'SER' not found" >&2; exit 1
"#,
                dir.path().display()
            ),
        );
        let cleaner = Cleaner::new(
            adb.display().to_string(),
            "x".into(),
            Vec::new(),
            dir.path().join("node.cleanup.json"),
        );
        let result = cleaner
            .run(&command(), Some(Platform::Android), 0, Runners::none())
            .await;
        let error = result.error.unwrap();
        assert_eq!(error.code, "device_unreachable", "{error:?}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_ios_app_the_phone_keeps_closed_is_reinstalled_from_the_app_library() {
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, _) = ios_cleaner(dir.path(), None);
        let cleaner = cleaner.with_builds(library(dir.path(), &calls, &["com.corp.adhoc"]));

        let result = cleaner
            .run(&offering(), Some(Platform::Ios), 0, startable(&calls))
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        // The development-signed app is wiped in place, the ad-hoc one reinstalled.
        assert_eq!(body["cleared"], json!(["com.corp.beta", "com.corp.adhoc"]));
        let reinstall = step(&body, "reinstall_apps");
        assert_eq!(reinstall["status"], "done", "{reinstall}");
        assert_eq!(reinstall["detail"], "1 app(s)");
        let phone = calls.lock().unwrap().join("\n");
        assert!(
            phone.contains("fetch com.corp.adhoc 3.0 30 for cleanup:1"),
            "{phone}"
        );
        assert!(
            !phone.contains("fetch com.store.maps"),
            "an App Store install is never replaced"
        );
        assert!(
            !phone.contains("fetch com.corp.beta"),
            "wiped in place instead"
        );
        assert!(!phone.contains("xctrunner"), "the runner is never touched");

        // The build was fetched before the app was removed, then installed and deleted.
        let tool = std::fs::read_to_string(dir.path().join("calls.log")).unwrap();
        let at = |needle: &str| {
            tool.find(needle)
                .unwrap_or_else(|| panic!("no {needle}: {tool}"))
        };
        assert!(at("uninstall com.corp.adhoc") < at("com.corp.adhoc.ipa"));
        assert!(!dir.path().join("com.corp.adhoc.ipa").exists());
        // Still part of the baseline, and nothing is owed to the device.
        assert!(cleaner.baselines.lock().unwrap()["SER"].contains("com.corp.adhoc"));
        assert!(cleaner.pending.lock().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn nothing_is_uninstalled_without_a_build_in_hand() {
        let untouched = |dir: &Path| {
            let tool = std::fs::read_to_string(dir.join("calls.log")).unwrap();
            assert!(!tool.contains("uninstall com.corp.adhoc"), "{tool}");
        };
        // A Hub that does not offer builds is never asked.
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, _) = ios_cleaner(dir.path(), None);
        let cleaner = cleaner.with_builds(library(dir.path(), &calls, &["com.corp.adhoc"]));
        let result = cleaner
            .run(&command(), Some(Platform::Ios), 0, startable(&calls))
            .await;
        let body = result.result.unwrap();
        assert_eq!(step(&body, "reinstall_apps")["status"], "skipped");
        assert!(!calls.lock().unwrap().iter().any(|c| c.starts_with("fetch")));
        untouched(dir.path());

        // The library has no such build: the app stays, data and all.
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, _) = ios_cleaner(dir.path(), None);
        let cleaner = cleaner.with_builds(library(dir.path(), &calls, &[]));
        let result = cleaner
            .run(&offering(), Some(Platform::Ios), 0, startable(&calls))
            .await;
        let body = result.result.unwrap();
        let reinstall = step(&body, "reinstall_apps");
        assert_eq!(reinstall["status"], "skipped");
        assert!(reinstall["detail"]
            .as_str()
            .unwrap()
            .contains("1 have no matching build"));
        untouched(dir.path());

        // Too little of the cleanup's time is left to risk it: not even asked.
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, _) = ios_cleaner(dir.path(), None);
        let cleaner = cleaner.with_builds(library(dir.path(), &calls, &["com.corp.adhoc"]));
        let mut hurried = offering();
        hurried.deadline = (Utc::now() + chrono::Duration::seconds(90)).to_rfc3339();
        let result = cleaner
            .run(&hurried, Some(Platform::Ios), 0, Runners::none())
            .await;
        let body = result.result.unwrap();
        let reinstall = step(&body, "reinstall_apps");
        assert!(
            reinstall["detail"]
                .as_str()
                .unwrap()
                .contains("not enough time left"),
            "{reinstall}"
        );
        assert!(!calls.lock().unwrap().iter().any(|c| c.starts_with("fetch")));

        untouched(dir.path());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn without_a_runner_a_development_signed_app_is_reinstalled_instead_of_wiped() {
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, _) = ios_cleaner(dir.path(), None);
        let cleaner = cleaner.with_builds(library(dir.path(), &calls, &["com.corp.beta"]));
        let result = cleaner
            .run(&offering(), Some(Platform::Ios), 0, Runners::none())
            .await;
        let body = result.result.unwrap();
        assert_eq!(step(&body, "clear_app_data")["status"], "skipped");
        assert_eq!(body["cleared"], json!(["com.corp.beta"]));
        let phone = calls.lock().unwrap().join("\n");
        assert!(!phone.contains("wipe"), "{phone}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_app_that_could_not_be_put_back_fails_the_cleanup_and_is_owed_to_the_device() {
        let dir = tempfile::tempdir().unwrap();
        let (cleaner, calls, _) = ios_cleaner(dir.path(), None);
        let cleaner = cleaner.with_builds(library(dir.path(), &calls, &["com.corp.adhoc"]));
        std::fs::write(dir.path().join("install-fails"), "").unwrap();

        let result = cleaner
            .run(&offering(), Some(Platform::Ios), 0, Runners::none())
            .await;
        let error = result.error.unwrap();
        assert_eq!(error.code, "cleanup_failed");
        assert!(
            error
                .message
                .contains("com.corp.adhoc was uninstalled and could not be installed again")
                && error.message.contains("ApplicationVerificationFailed"),
            "{error:?}"
        );
        let tool = std::fs::read_to_string(dir.path().join("calls.log")).unwrap();
        assert_eq!(tool.matches(" install ").count(), 2, "tried twice: {tool}");

        // A restarted Node still knows, and a Hub without builds cannot settle the debt.
        let again = Cleaner::new(
            "/nonexistent/adb".into(),
            dir.path().join("ideviceinstaller").display().to_string(),
            Vec::new(),
            dir.path().join("node.cleanup.json"),
        )
        .with_builds(library(dir.path(), &calls, &["com.corp.adhoc"]));
        let result = again
            .run(&command(), Some(Platform::Ios), 0, Runners::none())
            .await;
        assert!(result
            .error
            .unwrap()
            .message
            .contains("offers no build to put it back"));

        // The next round that can, puts it back: the device is whole again and so is its baseline.
        std::fs::remove_file(dir.path().join("install-fails")).unwrap();
        let result = again
            .run(&offering(), Some(Platform::Ios), 0, Runners::none())
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        assert_eq!(
            step(&result.result.unwrap(), "reinstall_apps")["status"],
            "done"
        );
        assert!(!dir.path().join("gone.com.corp.adhoc").exists());
        assert!(again.baselines.lock().unwrap()["SER"].contains("com.corp.adhoc"));
        assert!(again.pending.lock().unwrap().is_empty());
    }

    #[test]
    fn a_simulators_grant_record_survives_a_node_restart() {
        use crate::simulator::{self, SimLocale};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.cleanup.json");
        let cleaner = Cleaner::new("adb".into(), "idi".into(), Vec::new(), path.clone());
        let record: Settings = [
            (simulator::APPEARANCE_SETTING.into(), Some("light".into())),
            (
                simulator::LANGUAGES_SETTING.into(),
                Some("en-IN,hi-IN".into()),
            ),
            (simulator::REGION_SETTING.into(), None),
        ]
        .into();
        cleaner.settings.replace("SIM", Some(record.clone()));
        drop(cleaner);

        let restarted = Cleaner::new("adb".into(), "idi".into(), Vec::new(), path);
        let back = restarted.recorded_settings("SIM").unwrap();
        assert_eq!(back, record);
        assert_eq!(
            simulator::recorded_locale(&back),
            Some(SimLocale {
                languages: Some(vec!["en-IN".into(), "hi-IN".into()]),
                region: None
            })
        );
    }

    #[test]
    fn settings_written_from_many_threads_all_reach_the_file() {
        let dir = tempfile::tempdir().unwrap();
        // A directory that does not exist yet is made.
        let path = dir.path().join("state").join("node.settings.json");
        let store = Arc::new(SettingsStore::open(path.clone()));
        let writers: Vec<_> = (0..16)
            .map(|i| {
                let store = store.clone();
                std::thread::spawn(move || {
                    for j in 0..10 {
                        store.update(&format!("D{i}"), |r| {
                            r.insert(format!("k{j}"), Some(j.to_string()));
                        });
                    }
                })
            })
            .collect();
        for w in writers {
            w.join().unwrap();
        }
        let back = SettingsStore::open(path);
        for i in 0..16 {
            assert_eq!(back.get(&format!("D{i}")).unwrap().len(), 10);
        }
        let leftovers = std::fs::read_dir(dir.path().join("state"))
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(leftovers, 0);
    }

    #[tokio::test]
    async fn a_simulators_grant_keeps_what_was_recorded_before_it() {
        use crate::simulator::{self, tests::fake};
        let udid = "FAKESIM-grant-merge";
        let sim = fake(udid);
        sim.set("AppleLanguages", "(\n    \"de-DE\"\n)");
        sim.set("AppleLocale", "de_DE");
        sim.set("appearance", "dark");
        let dir = tempfile::tempdir().unwrap();
        let cleaner = Cleaner::new(
            "adb".into(),
            "idi".into(),
            Vec::new(),
            dir.path().join("node.cleanup.json"),
        );
        // device.configure recorded English before changing it, ahead of the grant's read.
        cleaner.settings.update(udid, |r| {
            simulator::insert_locale(
                r,
                simulator::SimLocale {
                    languages: Some(vec!["en".into()]),
                    region: Some("en_US".into()),
                },
            )
        });
        cleaner.remember_settings(Some(Platform::Ios), udid).await;
        let record = cleaner.recorded_settings(udid).unwrap();
        assert_eq!(record[simulator::LANGUAGES_SETTING].as_deref(), Some("en"));
        assert_eq!(record[simulator::REGION_SETTING].as_deref(), Some("en_US"));
        assert_eq!(
            record[simulator::APPEARANCE_SETTING].as_deref(),
            Some("dark")
        );
        // A read that fails leaves the record as it was.
        sim.remove("appearance");
        cleaner.remember_settings(Some(Platform::Ios), udid).await;
        assert_eq!(cleaner.recorded_settings(udid).unwrap(), record);
    }

    /// `listapps` output goes through `plutil`, which only macOS has.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_cold_simulator_is_booted_before_its_baseline_is_listed() {
        use crate::simulator::tests::fake;
        let udid = "FAKESIM-baseline-boot";
        let sim = fake(udid);
        sim.set("shutdown", "");
        sim.set("boot_delay", "1");
        // Right after the boot the list has no user apps yet, as on a real simulator.
        sim.set("apps_late", "2");
        sim.set(
            "listapps",
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>com.example.kept</key><dict><key>ApplicationType</key><string>User</string></dict>
<key>com.apple.Preferences</key><dict><key>ApplicationType</key><string>System</string></dict>
</dict></plist>"#,
        );
        let dir = tempfile::tempdir().unwrap();
        let mut cleaner = Cleaner::new(
            "adb".into(),
            "idi".into(),
            Vec::new(),
            dir.path().join("node.cleanup.json"),
        );
        // Shorter than the boot and the wait: a simulator's baseline has its own limit.
        cleaner.baseline_timeout = Duration::from_millis(500);
        cleaner.remember_baseline(Some(Platform::Ios), udid).await;
        assert_eq!(
            cleaner.baselines.lock().unwrap().get(udid),
            Some(&BTreeSet::from(["com.example.kept".to_string()]))
        );
    }

    /// On a simulator of your own (it is booted, apps are installed and removed, its locale and
    /// appearance are changed and put back):
    ///
    ///   XENON_TEST_SIMULATOR=<udid> XENON_TEST_SIMULATOR_APPS=<kept.app>,<added.app> \
    ///     cargo test -p xenon-node simulator_live -- --ignored --nocapture
    ///
    /// Two simulator builds with different bundle ids, neither kept by `is_kept`: the first is
    /// installed before the grant and must survive, the second after it and must be removed.
    /// The cleanup runs on a second Cleaner read from the same files, as after a Node restart.
    #[tokio::test]
    #[ignore]
    async fn simulator_live_cleanup_removes_what_a_session_added_and_puts_settings_back() {
        use crate::device_config::{simulator_configure, Request};
        use crate::simulator::{self, SimLocale};
        let udid = std::env::var("XENON_TEST_SIMULATOR").expect("XENON_TEST_SIMULATOR");
        let apps = std::env::var("XENON_TEST_SIMULATOR_APPS").expect("XENON_TEST_SIMULATOR_APPS");
        let (kept_app, added_app) = apps.split_once(',').expect("two .app paths");
        let bundle_id = |app: &str| {
            let out = std::process::Command::new("plutil")
                .args(["-extract", "CFBundleIdentifier", "raw", "-o", "-"])
                .arg(format!("{app}/Info.plist"))
                .output()
                .unwrap();
            String::from_utf8(out.stdout).unwrap().trim().to_string()
        };
        let (kept, added) = (bundle_id(kept_app), bundle_id(added_app));
        assert!(kept != added && !is_kept(&kept, &[]) && !is_kept(&added, &[]));
        simulator::mark_for_test(&udid);
        simulator::boot(&udid).await.unwrap();
        let install = |app: &str| {
            let status = std::process::Command::new("xcrun")
                .args(["simctl", "install", &udid, app])
                .status()
                .unwrap();
            assert!(status.success(), "installing {app}");
        };
        let _ = simulator::uninstall(&udid, &added).await;
        install(kept_app);
        // Shut down, so the grant's own boot is the one that brings it up.
        let _ = std::process::Command::new("xcrun")
            .args(["simctl", "shutdown", &udid])
            .status();

        // The grant: booted, then baseline and settings recorded.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.cleanup.json");
        let cleaner = Cleaner::new("adb".into(), "idi".into(), Vec::new(), path.clone());
        let store = cleaner.settings_store();
        cleaner.remember_baseline(Some(Platform::Ios), &udid).await;
        cleaner.remember_settings(Some(Platform::Ios), &udid).await;
        let record = cleaner.recorded_settings(&udid).expect("settings recorded");
        let before = simulator::recorded_locale(&record).unwrap();
        let before_mode = record[simulator::APPEARANCE_SETTING].clone().unwrap();
        println!("recorded at the grant: {record:?}");

        // The session: an app added, appearance flipped, locale changed (not while busy).
        install(added_app);
        let target = if before.languages.as_deref() == Some(&["de-DE".to_string()][..]) {
            "fr-FR"
        } else {
            "de-DE"
        };
        let other = if before_mode == "dark" {
            "light"
        } else {
            "dark"
        };
        let params = |v: Value| match v {
            Value::Object(m) => m,
            _ => unreachable!(),
        };
        let request = Request::parse(&params(json!({ "locale": "ja-JP" }))).unwrap();
        let refused = simulator_configure(&udid, &request, true, &store, &mut Vec::new())
            .await
            .unwrap_err();
        assert_eq!(refused.code, "device_busy");
        assert_eq!(simulator::locale(&udid).await.unwrap(), before);
        let request =
            Request::parse(&params(json!({ "locale": target, "appearance": other }))).unwrap();
        let started = std::time::Instant::now();
        let mut applied = Vec::new();
        simulator_configure(&udid, &request, false, &store, &mut applied)
            .await
            .unwrap_or_else(|e| panic!("{}: {}", e.code, e.message));
        println!(
            "configured {applied:?} in {:.1} s",
            started.elapsed().as_secs_f64()
        );
        let wanted = SimLocale::of(&crate::device_config::Locale::parse(target).unwrap());
        assert_eq!(simulator::locale(&udid).await.unwrap(), wanted);
        assert_eq!(
            simulator::appearance(&udid).await.unwrap().as_deref(),
            Some(other)
        );
        drop(cleaner);
        drop(store);

        // The cleanup, on a Node restarted since the grant.
        let restarted = Cleaner::new("adb".into(), "idi".into(), Vec::new(), path);
        let mut command = command();
        command.device_udid = udid.clone();
        let started = std::time::Instant::now();
        let result = restarted
            .run(&command, Some(Platform::Ios), 0, Runners::none())
            .await;
        println!(
            "cleanup in {:.1} s: {:?}",
            started.elapsed().as_secs_f64(),
            result.result
        );
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        assert_eq!(body["uninstalled"], json!([added]));
        let now = simulator::user_apps(&udid).await.unwrap();
        assert!(now.contains(&kept) && !now.contains(&added), "{now:?}");
        assert_eq!(simulator::locale(&udid).await.unwrap(), before);
        assert_eq!(
            simulator::appearance(&udid).await.unwrap().as_deref(),
            Some(before_mode.as_str())
        );
        assert!(restarted.recorded_settings(&udid).is_none());
        simulator::uninstall(&udid, &kept).await.unwrap();
    }
}
