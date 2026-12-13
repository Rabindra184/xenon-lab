//! Xenon Node agent. Connects outbound to a Xenon Hub, reports the devices attached to this
//! host and answers lease commands. See docs/adr/0001 and 0003.
//!
//! Environment:
//!   XENON_HUB_URL            Hub URL, e.g. http://hub:4723 (required)
//!   XENON_ENROLLMENT_TOKEN   bootstrap secret for the first connection: an organisation's single-use
//!                            xne_… token, or the Hub's shared XENON_NODE_TOKEN (legacy)
//!   XENON_HUB_CA_FILE        PEM CA(s) to trust for a wss:// Hub, besides the system roots
//!   XENON_NODE_NAME          defaults to the host name
//!   XENON_NODE_STATE         credential and fencing state file, default ~/.xenon/node-<name>.json;
//!                            the client certificate and key live beside it (<state>.cert.pem/.key.pem)
//!   XENON_ADB                adb binary, default "adb"
//!   XENON_IDEVICEINSTALLER   ideviceinstaller binary for iOS cleanup, default "ideviceinstaller"
//!                            (clearing app data on iOS also needs XENON_IOS_INPUT_XCTESTRUN)
//!   XENON_CLEANUP_KEEP       comma-separated package/bundle ids cleanup never touches (`id*` = prefix)
//!   XENON_IOS_WDA_XCTESTRUN  xctestrun of the WebDriverAgent iOS WebDriver sessions run on
//!                            (native/ios-wda/build.sh); without it iOS sessions are refused
//!   XENON_IPROXY             iproxy binary for that WebDriverAgent, default "iproxy"
//!   XENON_IOS_RENEW_COMMAND  shell command that renews an iOS runner's provisioning profile, e.g.
//!                            /path/to/native/ios-renew-runner.sh; the Node runs it while no iOS
//!                            runner is in use. Without it the Node only warns (ADR-0022)
//!   XENON_IOS_RENEW_BEFORE_HOURS  renew when less than this is left of a profile, default 48,
//!                            at most 144
//!   XENON_IOS_WAKE           0 never wakes an iPhone whose screen is off at a lease grant
//!   XENON_AUDIO_PROBE        0 skips probing Android audio capture when a device attaches
//!   XENON_HEALTH_INTERVAL_S  seconds between health samples (ADR-0023), default 60 (5 to 240), 0 off
//!   XENON_NET_PROXY_DEVICE_PORT  phone port of a private-network tunnel's proxy (ADR-0025),
//!                            default 18765
//!   XENON_ANDROID_AGENT      directory of the Android agent APKs (agent-debug.apk and its test
//!                            APK): `run-test`, and on-phone shaping when the APK carries the
//!                            shaper (ADR-0049); default native/android-agent/agent/build/outputs/apk
//!   XENON_ANDROID_VPN_EMULATORS  1 shapes emulators through the agent's VPN instead of their
//!                            console (tests of the real-phone path only)
//!   XENON_SIMULATOR_APP_INSTALL  1 lets the Hub's app library install builds on this Node's iOS
//!                            simulators (ADR-0039); off by default, since a simulator app runs as
//!                            the Node's macOS user: run such a Node under a dedicated user
//!   RUST_LOG                 log filter, default "info"; never lets the WebSocket or iPhone
//!                            library below "info" (they would log what they carry)
//!   OTEL_EXPORTER_OTLP_ENDPOINT  export OpenTelemetry spans of Appium sessions, commands,
//!                            cleanups and uploads over OTLP HTTP/protobuf to this collector (e.g.
//!                            http://collector:4318), joined to the Hub's traces (docs/adr/0040).
//!                            Unset, nothing is exported. The other standard OTEL_* variables
//!                            apply (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, _HEADERS,
//!                            OTEL_SERVICE_NAME, OTEL_RESOURCE_ATTRIBUTES, OTEL_TRACES_SAMPLER,
//!                            OTEL_SDK_DISABLED); the protocol is always http/protobuf
//!
//! `xenon-node run-test <test.yaml> --udid <udid>` runs a Xenon test on a local device with the
//! native agents instead (src/native, ADR-0009).
//!
//! `xenon-node ios-capture-setup --udid <udid> [--out <dir>]` sets an iPhone up for network
//! capture through this Node (ios_proxy.rs): run it with the Node's own environment
//! (XENON_NODE_STATE or XENON_NODE_NAME, and XENON_IOS_CAPTURE_*). It writes the capture CA
//! profile to <dir> (default: the current directory) and prints the phone's port, PAC URL and
//! steps. No Hub connection or lease is needed, and the running Node takes it in without a restart.
//!
//! `xenon-node android-capture-setup --serial <serial>` sets a real Android phone up to read HTTPS
//! through capture (android_capture.rs): it pushes the capture CA to the phone, opens its security
//! settings, records the phone and prints the steps. Start the Node once first so it has made its CA.

use anyhow::Result;
use tokio::sync::watch;
use tracing::{info, warn};
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use xenon_node::{
    adb, config, hub, ios, native, renewal, sim_install, simulator, state, telemetry,
};

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let run_test = args.first().map(String::as_str) == Some("run-test");
    let ios_setup = args.first().map(String::as_str) == Some("ios-capture-setup");
    let android_setup = args.first().map(String::as_str) == Some("android-capture-setup");
    // Both setup commands are one-shot tools: no telemetry, no open-files raise.
    let ios_setup_or_android = ios_setup || android_setup;
    // The log filter is the log's alone, so RUST_LOG never decides what spans are exported; the
    // Node's own spans (telemetry::TARGET) never show in the log.
    let log = telemetry::log_layer(
        tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
    );
    // Spans only for the agent, and only when an OTLP endpoint is configured (docs/adr/0040).
    // Logged once the log is up. Never the endpoint itself: it may carry credentials.
    let mut spans_failed = None;
    let mut exporting_to = None;
    let telemetry =
        if !run_test && !ios_setup_or_android && telemetry::enabled(telemetry::process_env) {
            match telemetry::endpoint(telemetry::process_env) {
                Err(why) => {
                    spans_failed = Some(why);
                    None
                }
                Ok(endpoint) => match telemetry::Telemetry::start(&endpoint, telemetry::resource())
                {
                    Ok(t) => {
                        exporting_to = Some(telemetry::endpoint_for_log(&endpoint));
                        Some(t)
                    }
                    Err(e) => {
                        spans_failed = Some(e.to_string());
                        None
                    }
                },
            }
        } else {
            None
        };
    let spans = telemetry.as_ref().map(|t| t.layer());
    tracing_subscriber::registry().with(log).with(spans).init();
    if let Some(why) = spans_failed {
        warn!(reason = why, "OpenTelemetry export not started");
    } else if let Some(to) = exporting_to {
        info!(collector = to, "exporting OpenTelemetry spans");
    }

    // Before anything opens a socket. A failure leaves the limit as it was: worth a warning, not
    // a refusal to start.
    #[cfg(unix)]
    if !run_test && !ios_setup_or_android {
        match xenon_node::limits::raise_open_files_limit() {
            Ok((before, after)) if after != before => {
                info!(before, after, "raised the open files limit")
            }
            Ok((_, after)) => info!(limit = after, "open files limit"),
            Err(e) => warn!("cannot raise the open files limit: {e}"),
        }
    }

    if run_test {
        let code = native::cli(&args[1..]).await?;
        std::process::exit(code);
    }
    if ios_setup {
        match ios_capture_setup(&args[1..]) {
            Ok(text) => {
                print!("{text}");
                return Ok(());
            }
            Err(e) => {
                eprintln!("xenon-node ios-capture-setup: {e:#}");
                std::process::exit(2);
            }
        }
    }

    if android_setup {
        match android_capture_setup(&args[1..]).await {
            Ok(text) => {
                print!("{text}");
                return Ok(());
            }
            Err(e) => {
                eprintln!("xenon-node android-capture-setup: {e:#}");
                std::process::exit(2);
            }
        }
    }

    let result = run_agent().await;
    // The last spans leave, or are given up on, within a few seconds.
    if let Some(telemetry) = telemetry {
        telemetry.shutdown().await;
    }
    result
}

async fn run_agent() -> Result<()> {
    let config = config::Config::from_env()?;
    let state = state::State::load(&config.state_path)?;
    sim_install::enable_installs(
        std::env::var("XENON_SIMULATOR_APP_INSTALL").is_ok_and(|v| v.trim() == "1"),
    );
    // What a Node that died mid-install left behind: unpacked apps and downloads.
    sim_install::sweep(&config.state_path.with_extension("apps"));
    // scrcpy forwards an earlier run wrote down and could not remove (docs/adr/0013).
    xenon_node::scrcpy::start_forward_records(
        &config.adb,
        &config.state_path.with_extension("scrcpy-forwards"),
    );
    info!(
        name = config.name,
        hub = config.hub_url,
        version = xenon_node::VERSION,
        "starting Xenon Node"
    );

    // Android devices from adb and, on macOS, iOS devices from devicectl, merged into one list.
    let (android_tx, android_rx) = watch::channel(Vec::new());
    // XENON_AUDIO_PROBE=0 turns off the audio capture probe on attach (ADR-0017).
    let probe_audio = std::env::var("XENON_AUDIO_PROBE").map_or(true, |v| v != "0");
    tokio::spawn(adb::discover(config.adb.clone(), android_tx, probe_audio));
    let (ios_tx, ios_rx) = watch::channel(Vec::new());
    let (sim_tx, sim_rx) = watch::channel(Vec::new());
    if cfg!(target_os = "macos") {
        tokio::spawn(ios::discover(ios_tx));
        // Simulators only when XENON_IOS_SIMULATORS names some (docs/adr/0039).
        if let Some(selection) = config.ios_simulators.clone() {
            tokio::spawn(simulator::discover(selection, sim_tx));
        }
    }
    let (apple_tx, apple_rx) = watch::channel(Vec::new());
    tokio::spawn(merge_inventories(ios_rx, sim_rx, apple_tx));
    let (inventory_tx, inventory_rx) = watch::channel(Vec::new());
    tokio::spawn(merge_inventories(android_rx, apple_rx, inventory_tx));

    // The iOS runners' provisioning profiles: say when they end, renew them when asked to.
    let runners: Vec<renewal::Runner> = [
        ("input", config.ios_input_xctestrun.clone()),
        ("wda", config.ios_wda_xctestrun.clone()),
    ]
    .into_iter()
    .filter_map(|(kind, xctestrun)| {
        Some(renewal::Runner {
            kind,
            xctestrun: xctestrun?,
        })
    })
    .collect();
    if !runners.is_empty() {
        tokio::spawn(renewal::watch(
            runners,
            renewal::Settings {
                command: config.ios_renew_command.clone(),
                before: config.ios_renew_before,
            },
        ));
    }

    let agent = hub::Agent::new(config, state, inventory_rx)?;
    // Put back any phone proxy a crashed session left (ADR-0025); unattached phones wait.
    let network = agent.network();
    tokio::spawn(async move { network.restore_all().await });
    let streams = agent.streams();
    let automation = agent.automation();
    let recorder = agent.recorder();
    tokio::select! {
        result = agent.run() => result,
        _ = shutdown_signal() => {
            info!("shutting down");
            // Stop scrcpy sessions so their adb port forwards are removed, not left behind.
            streams.close_all();
            automation.close_all().await;
            // Recordings in progress are finished into the spool and uploaded at the next start.
            recorder.shutdown().await;
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            Ok(())
        }
    }
}

/// Ctrl-C, or SIGTERM from a service manager or `kill`.
async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("installing the SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

async fn merge_inventories(
    mut android: watch::Receiver<Vec<xenon_proto::ReportedDevice>>,
    mut ios: watch::Receiver<Vec<xenon_proto::ReportedDevice>>,
    merged: watch::Sender<Vec<xenon_proto::ReportedDevice>>,
) {
    loop {
        let mut all = android.borrow_and_update().clone();
        all.extend(ios.borrow_and_update().iter().cloned());
        all.sort_by(|a, b| a.udid.cmp(&b.udid));
        merged.send_if_modified(|current| {
            let changed = *current != all;
            *current = all;
            changed
        });
        // When the iOS side is not running its sender is dropped; keep following Android alone.
        tokio::select! {
            changed = android.changed() => if changed.is_err() { return },
            changed = ios.changed(), if ios.has_changed().is_ok() => if changed.is_err() { continue },
        }
    }
}

const IOS_SETUP_USAGE: &str = "usage: xenon-node ios-capture-setup --udid <udid> [--out <dir>]";

/// Set an iPhone up for network capture through this Node; the text to print.
fn ios_capture_setup(args: &[String]) -> Result<String> {
    let (mut udid, mut out) = (None, None);
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--udid" => udid = args.next().cloned(),
            "--out" => out = args.next().map(std::path::PathBuf::from),
            "-h" | "--help" => return Ok(format!("{IOS_SETUP_USAGE}\n")),
            other => anyhow::bail!("unexpected argument {other:?}\n{IOS_SETUP_USAGE}"),
        }
    }
    let udid = udid.ok_or_else(|| anyhow::anyhow!("--udid is required\n{IOS_SETUP_USAGE}"))?;
    let ios = xenon_node::ios_proxy::parse_config(|name| std::env::var(name).ok())?.ok_or_else(
        || {
            anyhow::anyhow!(
                "iOS capture is off: set XENON_IOS_CAPTURE_BIND and XENON_IOS_CAPTURE_ALLOW as the Node has them"
            )
        },
    )?;
    let host = xenon_node::ios_proxy::proxy_host()
        .ok_or_else(|| anyhow::anyhow!("this machine has no name phones can reach"))?;
    let name = config::node_name()?;
    let state_path = config::state_path(&name)?;
    let out = out.unwrap_or_else(|| std::path::PathBuf::from("."));
    xenon_node::ios_proxy::run_setup(&state_path, &name, &ios, &host, &udid, &out)
}

const ANDROID_SETUP_USAGE: &str = "usage: xenon-node android-capture-setup --serial <serial>";

/// Set a real Android phone up to trust this Node's capture CA; the text to print.
async fn android_capture_setup(args: &[String]) -> Result<String> {
    let mut serial = None;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--serial" => serial = args.next().cloned(),
            "-h" | "--help" => return Ok(format!("{ANDROID_SETUP_USAGE}\n")),
            other => anyhow::bail!("unexpected argument {other:?}\n{ANDROID_SETUP_USAGE}"),
        }
    }
    let serial =
        serial.ok_or_else(|| anyhow::anyhow!("--serial is required\n{ANDROID_SETUP_USAGE}"))?;
    let name = config::node_name()?;
    let state_path = config::state_path(&name)?;
    let adb = std::env::var("XENON_ADB").unwrap_or_else(|_| "adb".to_string());
    xenon_node::android_capture::run_setup(&adb, &state_path, &serial).await
}
