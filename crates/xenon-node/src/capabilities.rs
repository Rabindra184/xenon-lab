//! What this Node will attempt on each device (docs/adr/0019). Derived from the device's platform
//! and the Node's configuration only: no probing of the device. The same table answers the Hub's
//! inventory and the Node's own `unsupported` refusals, so the two cannot disagree.

use crate::apps::SESSION_APP;
use crate::config::Config;
use xenon_proto::{Platform, ReportedDevice};

pub const STREAM: &str = "stream.open";
/// Touches and keys on a live stream; no command of its own.
pub const INPUT: &str = "screen.input";
/// Wheel scrolling on a live stream (scrcpy only).
pub const SCROLL: &str = "screen.scroll";
/// Pasting text on a live stream (scrcpy only; cleared again at cleanup).
pub const PASTE: &str = "screen.paste";
pub const RECORDING: &str = "session.recording";
pub const SCREENSHOT: &str = "device.screenshot";
pub const APP_INSTALL: &str = "app.install";
pub const APP_UNINSTALL: &str = "app.uninstall";
pub const APP_LAUNCH: &str = "app.launch";
pub const APP_TERMINATE: &str = "app.terminate";
pub const CLEANUP: &str = "device.cleanup";
pub const AUTOMATION: &str = "automation.start";
/// A live view of the device's log (docs/adr/0029).
pub const LOGS: &str = "device.logs.open";
/// Reading the device's clipboard as text (docs/adr/0029).
pub const CLIPBOARD: &str = "device.clipboard";
/// Settings `device.configure` can change (docs/adr/0024), one capability each: support differs
/// per setting, so the command name alone says too little.
pub const LOCALE: &str = "device.locale";
pub const TIME_ZONE: &str = "device.time_zone";
pub const APPEARANCE: &str = "device.appearance";
pub const FONT_SCALE: &str = "device.font_scale";
pub const DISPLAY_DENSITY: &str = "device.display_density";
pub const TIME: &str = "device.time";
pub const LOCATION: &str = "device.location";
/// A screen-lock PIN the session sets and cleanup removes (CFG-015, docs/adr/0055).
pub const SCREEN_LOCK: &str = "device.screen_lock";
pub const ORIENTATION: &str = "device.orientation";

/// The parts of the Node's configuration that decide what it can do.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Features {
    /// `XENON_IOS_CAPTURE_APP` is set: iPhones can be streamed and recorded.
    pub ios_capture: bool,
    /// `XENON_IOS_INPUT_XCTESTRUN` is set: input on an iPhone stream.
    pub ios_input: bool,
    /// `XENON_IOS_WDA_XCTESTRUN` is set: WebDriver sessions on an iPhone (XEN-051).
    pub ios_wda: bool,
    /// The Appium Settings APK is known: Android locale and simulated location (ADR-0024).
    pub android_settings: bool,
}

impl Features {
    pub fn from_config(config: &Config) -> Self {
        Features {
            ios_capture: config.ios_capture_app.is_some(),
            ios_input: config.ios_input_xctestrun.is_some(),
            ios_wda: config.ios_wda_xctestrun.is_some(),
            android_settings: config.android_settings_apk.is_some(),
        }
    }
}

/// Whether the Node's iPhones are expected to have Developer Mode on: a runner is configured, and
/// runners need it. A promise about the setup, not a probe; a phone without it, or not unlocked
/// since it started, fails at run time.
fn developer_services(features: Features) -> bool {
    features.ios_input || features.ios_wda
}

/// Every capability of a device on this Node, in a stable order.
pub fn of(platform: Platform, features: Features) -> Vec<&'static str> {
    let mut all = Vec::new();
    match platform {
        Platform::Android => all.extend([
            STREAM,
            INPUT,
            SCROLL,
            PASTE,
            RECORDING,
            SCREENSHOT,
            APP_INSTALL,
            SESSION_APP,
            APP_UNINSTALL,
            APP_LAUNCH,
            APP_TERMINATE,
        ]),
        Platform::Ios => {
            if features.ios_capture {
                all.extend([STREAM, RECORDING]);
                // Input rides on a stream, so it needs the capture helper too.
                if features.ios_input {
                    all.push(INPUT);
                }
            }
            // Stills, launch and terminate go through the instruments services
            // (`ios_instruments.rs`), which need Developer Mode, as the runners this Node is
            // configured with do. No developer disk image: they worked on a restarted phone with
            // none mounted.
            if developer_services(features) {
                all.push(SCREENSHOT);
            }
            all.extend([APP_INSTALL, SESSION_APP, APP_UNINSTALL]);
            if developer_services(features) {
                all.extend([APP_LAUNCH, APP_TERMINATE]);
            }
        }
    }
    // Android's logcat and the iPhone's syslog relay need nothing configured.
    all.push(LOGS);
    // Android through Appium Settings' input method; an iPhone through CoreDevice, which needs
    // Developer Mode (`ios_pasteboard.rs`; `stamp` leaves it off an iOS too old for it).
    let clipboard = match platform {
        Platform::Android => features.android_settings,
        Platform::Ios => developer_services(features),
    };
    if clipboard {
        all.push(CLIPBOARD);
    }
    all.push(CLEANUP);
    // The Node runs iOS sessions only on a WebDriverAgent it starts itself (XEN-051).
    if platform == Platform::Android || features.ios_wda {
        all.push(AUTOMATION);
    }
    all.extend(settings(platform, features));
    all
}

/// Every capability of an iOS simulator (docs/adr/0039), all through `xcrun simctl` or the
/// session's own WebDriverAgent; the Node's iPhone runners and capture helper play no part.
/// app.install, only with `XENON_SIMULATOR_APP_INSTALL=1` (a simulator app runs as the Node's
/// macOS user), takes the library's simulator builds: zipped `.app`s the Node unpacks itself,
/// checked, and installs with `simctl install` (sim_install.rs, XEN-188); never an IPA. Not offered: the clipboard, and network shaping or capture. The locale restarts the simulator's home screen, so it is refused while
/// an Appium session runs (`device_config.rs`).
pub fn of_simulator() -> Vec<&'static str> {
    let mut all = vec![
        STREAM,
        INPUT,
        RECORDING,
        SCREENSHOT,
        APP_UNINSTALL,
        APP_LAUNCH,
        APP_TERMINATE,
        LOGS,
        CLEANUP,
        AUTOMATION,
        APPEARANCE,
        LOCALE,
        LOCATION,
    ];
    if crate::sim_install::installs_enabled() {
        all.extend([APP_INSTALL, SESSION_APP]);
    }
    all
}

/// Every capability of the device `udid`: a simulator's own list, else its platform's.
pub fn of_device(platform: Platform, udid: &str, features: Features) -> Vec<&'static str> {
    if platform == Platform::Ios && crate::simulator::is_simulator(udid) {
        of_simulator()
    } else {
        let mut all = of(platform, features);
        // An iPad's rotation is not offered: the input runner's orientation was only measured on
        // an iPhone.
        if platform == Platform::Ios && crate::ios::is_ipad(udid) {
            all.retain(|c| *c != ORIENTATION);
        }
        all
    }
}

/// The settings `device.configure` can change on a device (docs/adr/0024). What is missing was
/// measured impossible, or unproven, on that platform.
fn settings(platform: Platform, features: Features) -> Vec<&'static str> {
    match platform {
        Platform::Android => {
            // Not dark mode: `cmd uimode night` is refused by Samsung's lock, and no phone was
            // seen to take it. The Node can still set and restore it; it is not offered.
            // The screen lock through `cmd lock_settings` (Android 8+; refused at run time below).
            let mut all = vec![
                TIME_ZONE,
                FONT_SCALE,
                DISPLAY_DENSITY,
                TIME,
                SCREEN_LOCK,
                ORIENTATION,
            ];
            // Locale and mock location go through Appium Settings, which the Node installs.
            if features.android_settings {
                all.extend([LOCALE, LOCATION]);
            }
            all
        }
        Platform::Ios => {
            // Lockdown takes the language and region; it ignores time zone and clock writes, and
            // the input runner sets appearance but cannot tell Automatic from a fixed value or put
            // Automatic back (measured 2026-12-01, docs/adr/0024), so it is not offered.
            let mut all = vec![LOCALE];
            // Location simulation is a developer service as well.
            if developer_services(features) {
                all.push(LOCATION);
            }
            // Rotation goes through the input runner (iPads are dropped in `of_device`).
            if features.ios_input {
                all.push(ORIENTATION);
            }
            all
        }
    }
}

/// Every setting capability, for the Node's own checks of `device.configure`.
pub const SETTINGS: [&str; 9] = [
    LOCALE,
    TIME_ZONE,
    APPEARANCE,
    FONT_SCALE,
    DISPLAY_DENSITY,
    TIME,
    LOCATION,
    SCREEN_LOCK,
    ORIENTATION,
];

/// Whether `name` is in the vocabulary at all: lease and stream-close commands are not device
/// capabilities and are never refused by this table.
pub fn is_capability(name: &str) -> bool {
    [
        STREAM,
        INPUT,
        SCROLL,
        PASTE,
        RECORDING,
        SCREENSHOT,
        APP_INSTALL,
        SESSION_APP,
        APP_UNINSTALL,
        APP_LAUNCH,
        APP_TERMINATE,
        CLEANUP,
        AUTOMATION,
        LOGS,
        CLIPBOARD,
    ]
    .contains(&name)
        || SETTINGS.contains(&name)
}

pub fn supports(platform: Platform, features: Features, capability: &str) -> bool {
    of(platform, features).contains(&capability)
}

/// `supports` for one device: a simulator answers from its own list.
pub fn supports_on(platform: Platform, udid: &str, features: Features, capability: &str) -> bool {
    of_device(platform, udid, features).contains(&capability)
}

/// Whether lockdown offers CoreDeviceProxy, the way to CoreDevice services: iOS 17.4 and later.
fn has_core_device(os_version: &str) -> bool {
    let mut parts = os_version.split('.').map(|p| p.parse::<u32>().ok());
    let major = parts.next().flatten();
    let minor = parts.next().flatten().unwrap_or(0);
    major.is_some_and(|major| (major, minor) >= (17, 4))
}

/// A real iPhone set up against this Node, with its proxies serving: the one rule for both
/// `network.capture` and (with private routing) `network.tunnel`, so a tunnel is never offered
/// where capture is not.
fn iphone_captures(d: &ReportedDevice) -> bool {
    d.platform == Platform::Ios
        && !crate::simulator::is_simulator(&d.udid)
        && crate::ios_proxy::is_set_up(&d.udid)
}

/// The inventory as the Hub should see it: each device with its capabilities.
pub fn stamp(devices: Vec<ReportedDevice>, features: Features) -> Vec<ReportedDevice> {
    devices
        .into_iter()
        .map(|mut d| {
            let old_iphone = d.platform == Platform::Ios && !has_core_device(&d.os_version);
            d.capabilities = Some(
                of_device(d.platform, &d.udid, features)
                    .iter()
                    .filter(|c| !(old_iphone && **c == CLIPBOARD))
                    .chain(
                        crate::network_profile::capabilities_of(d.platform, &d.udid, &d.os_version)
                            .iter(),
                    )
                    // Capture points an Android phone's proxy over adb (docs/adr/0034); a real
                    // iPhone's Wi-Fi proxy is set once by hand, so only one set up against this
                    // Node, with its proxies serving, is offered (`ios_proxy`).
                    .chain(
                        (d.platform == xenon_proto::Platform::Android || iphone_captures(&d))
                            .then_some(&crate::capture::CAPABILITY),
                    )
                    // A real iPhone's tunnel rides that same proxy, so it is offered only where
                    // capture is and the PAC sends private names through it: else a staging
                    // host would go direct from the phone and never reach the tunnel. An Android
                    // phone's tunnel stays the Node's (`supported_commands`).
                    .chain(
                        (iphone_captures(&d) && crate::ios_proxy::private_through_proxy())
                            .then_some(&crate::net_tunnel::CAPABILITY),
                    )
                    // An emulator the Node can put its capture CA on (probed at attach).
                    .chain(
                        (d.platform == xenon_proto::Platform::Android
                            && crate::emulator_ca::supported(&d.udid))
                        .then_some(&crate::emulator_ca::CAPABILITY),
                    )
                    .map(|c| c.to_string())
                    .collect(),
            );
            d
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_simulator_answers_from_its_own_list_whatever_the_node_has() {
        crate::simulator::mark_for_test("SIM-1");
        let none = Features::default();
        let sim = of_device(Platform::Ios, "SIM-1", none);
        assert!(sim.contains(&AUTOMATION) && sim.contains(&STREAM) && sim.contains(&APPEARANCE));
        // Library builds made for the simulator install through simctl (XEN-188); nothing a
        // simulator cannot do is offered.
        // Only on a Node that opted in (XENON_SIMULATOR_APP_INSTALL=1, docs/adr/0039).
        assert!(!sim.contains(&APP_INSTALL) && sim.contains(&APP_UNINSTALL));
        // A session's library build (docs/adr/0060) under the same opt-in.
        assert!(!sim.contains(&SESSION_APP));
        crate::sim_install::enable_installs(true);
        let opted = of_device(Platform::Ios, "SIM-1", none);
        assert!(opted.contains(&APP_INSTALL) && opted.contains(&SESSION_APP));
        crate::sim_install::enable_installs(false);
        assert!(!sim.contains(&CLIPBOARD));
        assert!(supports_on(Platform::Ios, "SIM-1", none, LOCATION));
        // Locale through simctl's preferences, whatever the Node's lockdown access.
        assert!(supports_on(Platform::Ios, "SIM-1", none, LOCALE));
        let configurable: Vec<_> = sim.iter().filter(|c| SETTINGS.contains(c)).collect();
        assert_eq!(configurable, [&APPEARANCE, &LOCALE, &LOCATION]);
        // A real iPhone on the same Node still depends on what is configured.
        assert!(!supports_on(Platform::Ios, "REAL-1", none, AUTOMATION));
    }

    const NONE: Features = Features {
        ios_capture: false,
        ios_input: false,
        ios_wda: false,
        android_settings: false,
    };
    const ALL: Features = Features {
        ios_capture: true,
        ios_input: true,
        ios_wda: true,
        android_settings: true,
    };

    #[test]
    fn android_needs_nothing_configured_but_the_settings_app() {
        let without_settings = |f| {
            of(Platform::Android, f)
                .into_iter()
                .filter(|c| ![LOCALE, LOCATION, CLIPBOARD].contains(c))
                .collect::<Vec<_>>()
        };
        assert_eq!(without_settings(NONE), without_settings(ALL));
        for c in [STREAM, INPUT, RECORDING, SCREENSHOT, APP_LAUNCH, CLEANUP] {
            assert!(supports(Platform::Android, NONE, c), "{c}");
        }
    }

    #[test]
    fn ios_streams_and_records_only_with_the_capture_helper() {
        assert!(!supports(Platform::Ios, NONE, STREAM));
        assert!(!supports(Platform::Ios, NONE, RECORDING));
        assert!(supports(Platform::Ios, ALL, STREAM));
        assert!(supports(Platform::Ios, ALL, RECORDING));
        // The input runner alone is not enough: input rides on a stream.
        let runner_only = Features {
            ios_input: true,
            ..NONE
        };
        assert!(!supports(Platform::Ios, runner_only, INPUT));
        assert!(supports(Platform::Ios, ALL, INPUT));
    }

    #[test]
    fn ios_stills_launch_and_terminate_need_a_developer_mode_runner() {
        let capture_only = Features {
            ios_capture: true,
            ..NONE
        };
        for c in [SCREENSHOT, APP_LAUNCH, APP_TERMINATE] {
            assert!(!supports(Platform::Ios, NONE, c), "{c}");
            assert!(!supports(Platform::Ios, capture_only, c), "{c}");
            for runner in [
                Features {
                    ios_input: true,
                    ..NONE
                },
                Features {
                    ios_wda: true,
                    ..NONE
                },
            ] {
                assert!(supports(Platform::Ios, runner, c), "{c}");
            }
        }
        for c in [APP_INSTALL, APP_UNINSTALL, CLEANUP] {
            assert!(supports(Platform::Ios, NONE, c), "{c}");
        }
    }

    /// A library build named in a session's capabilities (docs/adr/0060): wherever the library
    /// may install one (a simulator's opt-in is checked with the rest of its list above).
    #[test]
    fn session_apps_go_where_library_installs_go() {
        assert!(of_device(Platform::Android, "SER", NONE).contains(&SESSION_APP));
        assert!(of_device(Platform::Ios, "REAL-1", ALL).contains(&SESSION_APP));
        assert!(is_capability(SESSION_APP));
    }

    #[test]
    fn ios_webdriver_sessions_need_the_nodes_webdriveragent() {
        assert!(!supports(Platform::Ios, NONE, AUTOMATION));
        let wda_only = Features {
            ios_wda: true,
            ..NONE
        };
        assert!(supports(Platform::Ios, wda_only, AUTOMATION));
        assert!(supports(Platform::Android, NONE, AUTOMATION));
    }

    #[test]
    fn cleanup_is_never_refused_and_lease_commands_are_not_capabilities() {
        for p in [Platform::Android, Platform::Ios] {
            assert!(supports(p, NONE, CLEANUP));
        }
        for name in [
            "lease.grant",
            "lease.end",
            "stream.close",
            "automation.stop",
        ] {
            assert!(!is_capability(name), "{name}");
        }
        for c in of(Platform::Android, ALL) {
            assert!(is_capability(c), "{c}");
        }
    }

    #[test]
    fn stamping_sets_the_list_on_every_device() {
        let device = |udid: &str, platform| ReportedDevice {
            udid: udid.into(),
            platform,
            os_version: "1".into(),
            model: None,
            manufacturer: None,
            name: None,
            device_type: None,
            ready: true,
            not_ready_reason: None,
            audio: None,
            capabilities: None,
        };
        let stamped = stamp(
            vec![device("a", Platform::Android), device("i", Platform::Ios)],
            NONE,
        );
        assert!(stamped[0]
            .capabilities
            .as_ref()
            .unwrap()
            .contains(&SCREENSHOT.to_string()));
        assert_eq!(
            stamped[1].capabilities.as_deref().unwrap(),
            [
                "app.install",
                "automation.app",
                "app.uninstall",
                "device.logs.open",
                "device.cleanup",
                "device.locale"
            ]
        );
    }

    fn device_on(udid: &str, platform: Platform) -> ReportedDevice {
        serde_json::from_value(serde_json::json!({
            "udid": udid,
            "platform": platform,
            "os_version": "18.0",
            "ready": true,
        }))
        .unwrap()
    }

    fn lists_capture(udid: &str, platform: Platform) -> bool {
        stamp(vec![device_on(udid, platform)], ALL)[0]
            .capabilities
            .as_ref()
            .unwrap()
            .contains(&crate::capture::CAPABILITY.to_string())
    }

    #[test]
    fn iphone_set_up_lists_network_capture() {
        crate::ios_proxy::note_set_up("CAP-IPHONE-1", true);
        assert!(lists_capture("CAP-IPHONE-1", Platform::Ios));
        crate::ios_proxy::note_set_up("CAP-IPHONE-1", false);
        assert!(!lists_capture("CAP-IPHONE-1", Platform::Ios));
    }

    #[test]
    fn iphone_not_set_up_does_not() {
        assert!(!lists_capture("CAP-IPHONE-2", Platform::Ios));
    }

    #[test]
    fn simulator_never_lists_network_capture() {
        crate::simulator::mark_for_test("CAP-SIM-1");
        crate::ios_proxy::note_set_up("CAP-SIM-1", true);
        assert!(!lists_capture("CAP-SIM-1", Platform::Ios));
        crate::ios_proxy::note_set_up("CAP-SIM-1", false);
    }

    fn lists_tunnel(udid: &str, platform: Platform) -> bool {
        stamp(vec![device_on(udid, platform)], ALL)[0]
            .capabilities
            .as_ref()
            .unwrap()
            .contains(&crate::net_tunnel::CAPABILITY.to_string())
    }

    /// With private routing off the PAC sends private and plain names direct from the phone: a
    /// tunnel to a staging host would never reach the Node.
    #[test]
    fn a_set_up_iphone_lists_network_tunnel_only_with_private_routing() {
        let _flag = crate::ios_proxy::PRIVATE_FLAG_TEST.blocking_lock();
        let udid = "TUN-IPHONE-1";
        crate::ios_proxy::note_set_up(udid, true);
        crate::ios_proxy::note_private(true);
        assert!(crate::ios_proxy::private_through_proxy());
        assert!(lists_tunnel(udid, Platform::Ios));
        crate::ios_proxy::note_private(false);
        assert!(!lists_tunnel(udid, Platform::Ios));
        assert!(
            lists_capture(udid, Platform::Ios),
            "capture is still offered"
        );
        crate::ios_proxy::note_private(true);
        crate::ios_proxy::note_set_up(udid, false);
        assert!(!lists_tunnel(udid, Platform::Ios), "not set up");
        crate::simulator::mark_for_test("TUN-SIM-1");
        crate::ios_proxy::note_set_up("TUN-SIM-1", true);
        assert!(!lists_tunnel("TUN-SIM-1", Platform::Ios), "a simulator");
        crate::ios_proxy::note_set_up("TUN-SIM-1", false);
        crate::ios_proxy::note_private(false);
    }

    /// An Android phone's tunnel is the Node's (`supported_commands`), matched there.
    #[test]
    fn android_devices_do_not_list_network_tunnel() {
        let _flag = crate::ios_proxy::PRIVATE_FLAG_TEST.blocking_lock();
        crate::ios_proxy::note_private(true);
        assert!(!lists_tunnel("TUN-ANDROID-1", Platform::Android));
        assert!(!lists_tunnel("emulator-5922", Platform::Android));
        crate::ios_proxy::note_private(false);
    }

    #[test]
    fn android_unchanged() {
        assert!(lists_capture("CAP-ANDROID-1", Platform::Android));
        assert!(lists_capture("emulator-5920", Platform::Android));
    }

    #[test]
    fn only_an_emulator_probed_able_lists_the_capture_ca() {
        let device = |udid: &str| ReportedDevice {
            udid: udid.into(),
            platform: Platform::Android,
            os_version: "13".into(),
            model: None,
            manufacturer: None,
            name: None,
            device_type: None,
            ready: true,
            not_ready_reason: None,
            audio: None,
            capabilities: None,
        };
        crate::emulator_ca::note("emulator-5910", true);
        crate::emulator_ca::note("emulator-5912", false);
        let stamped = stamp(
            vec![
                device("emulator-5910"),
                device("emulator-5912"),
                device("phone"),
            ],
            NONE,
        );
        let has = |i: usize| {
            stamped[i]
                .capabilities
                .as_ref()
                .unwrap()
                .contains(&crate::emulator_ca::CAPABILITY.to_string())
        };
        assert!(has(0));
        assert!(!has(1));
        assert!(!has(2));
        crate::emulator_ca::forget("emulator-5910");
    }

    #[test]
    fn logs_everywhere_and_the_clipboard_where_it_can_be_read() {
        for p in [Platform::Android, Platform::Ios] {
            assert!(supports(p, NONE, LOGS));
            assert!(!supports(p, NONE, CLIPBOARD));
        }
        assert!(supports(Platform::Android, ALL, CLIPBOARD));
        // Wheel scrolling is scrcpy's; an iPhone's input runner has no such event.
        assert!(of(Platform::Android, NONE).contains(&SCROLL));
        assert!(!of(Platform::Ios, ALL).contains(&SCROLL));
        assert!(!of_simulator().contains(&SCROLL));
        assert!(of(Platform::Android, NONE).contains(&PASTE));
        assert!(!of(Platform::Ios, ALL).contains(&PASTE));
        assert!(!of_simulator().contains(&PASTE));
        // An iPhone's through CoreDevice, which needs Developer Mode, as a runner implies.
        assert!(supports(Platform::Ios, ALL, CLIPBOARD));
        assert!(!of_simulator().contains(&CLIPBOARD));
        assert!(is_capability(CLIPBOARD) && is_capability(LOGS));
        assert!(!is_capability("device.logs.close"));
    }

    #[test]
    fn an_iphone_older_than_ios_17_4_is_not_offered_the_clipboard() {
        let iphone = |os: &str| -> ReportedDevice {
            serde_json::from_value(serde_json::json!({
                "udid": format!("IPHONE-{os}"),
                "platform": "ios",
                "os_version": os,
                "ready": true,
            }))
            .unwrap()
        };
        let offered = |os: &str| {
            let stamped = stamp(vec![iphone(os)], ALL);
            let capabilities = stamped[0].capabilities.clone().unwrap();
            capabilities.contains(&CLIPBOARD.to_string())
        };
        for os in ["17.4", "17.5.1", "18.0", "27.2.1"] {
            assert!(offered(os), "{os}");
        }
        for os in ["16.7", "17.0", "17.3.1", "", "unknown"] {
            assert!(!offered(os), "{os}");
        }
    }

    #[test]
    fn device_settings_follow_what_was_measured_per_platform() {
        for c in [TIME_ZONE, FONT_SCALE, DISPLAY_DENSITY, TIME] {
            assert!(supports(Platform::Android, NONE, c), "{c}");
            assert!(!supports(Platform::Ios, ALL, c), "{c}");
        }
        // Dark mode is unproven on Android and impossible to restore on iOS.
        assert!(!supports(Platform::Android, ALL, APPEARANCE));
        assert!(!supports(Platform::Ios, ALL, APPEARANCE));
        // Android locale and location need the Appium Settings APK.
        assert!(!supports(Platform::Android, NONE, LOCALE));
        assert!(!supports(Platform::Android, NONE, LOCATION));
        assert!(supports(Platform::Android, ALL, LOCALE));
        assert!(supports(Platform::Android, ALL, LOCATION));
        // iOS: the language over lockdown always; location only where a runner implies
        // Developer Mode.
        assert!(supports(Platform::Ios, NONE, LOCALE));
        assert!(!supports(Platform::Ios, NONE, LOCATION));
        let wda_only = Features {
            ios_wda: true,
            ..NONE
        };
        assert!(supports(Platform::Ios, wda_only, LOCATION));
        for c in SETTINGS {
            assert!(is_capability(c), "{c}");
        }
        assert!(!is_capability("device.configure"));
    }

    #[test]
    fn orientation_is_offered_on_android_and_real_iphones_only() {
        assert!(supports_on(Platform::Android, "A-1", NONE, ORIENTATION));
        let runner = Features {
            ios_input: true,
            ..NONE
        };
        assert!(supports_on(Platform::Ios, "REAL-ORI", runner, ORIENTATION));
        assert!(!supports_on(Platform::Ios, "REAL-ORI", NONE, ORIENTATION));
        crate::simulator::mark_for_test("SIM-1");
        assert!(!supports_on(Platform::Ios, "SIM-1", runner, ORIENTATION));
        crate::ios::mark_ipad_for_test("IPAD-ORI");
        assert!(!supports_on(Platform::Ios, "IPAD-ORI", runner, ORIENTATION));
    }
}
