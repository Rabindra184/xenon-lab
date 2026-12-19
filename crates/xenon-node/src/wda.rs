//! The WebDriverAgent an iOS WebDriver session runs on (XEN-051). The Node starts it, not Appium:
//! Appium's XCUITest driver spawns its `xcodebuild` detached, in a process group of its own, so the
//! Appium tree's watchdog (XEN-056) would never reach it, and on iOS 27 the runner must be started
//! by a host-initiated XCTest session anyway (ADR-0006). So the Node runs
//! `xcodebuild test-without-building` with a prebuilt xctestrun (`native/ios-wda/build.sh`) and an
//! `iproxy` forward, each as a [`ProcessTree`], and gives Appium the runner's URL through
//! `appium:webDriverAgentUrl`; Appium then only talks to it.

use crate::process_tree::ProcessTree;
use anyhow::{bail, Context, Result};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::time::sleep;
use tracing::{info, warn};

/// Below the Hub's 120 s `automation.start` timeout, so a runner that never comes up is reported
/// as this Node's error rather than as the Hub giving up.
const READY_TIMEOUT: Duration = Duration::from_secs(100);
/// xcodebuild needs a moment after SIGTERM to end its test session on the device.
const STOP_GRACE: Duration = Duration::from_secs(10);

/// The ports the runner listens on on the phone: WebDriverAgent's own defaults. Only the host side
/// of the forward is picked per session. The phone's port is fixed because a port that happens to
/// be free on this host can be in use on the phone (both pick ephemeral ports from the same range),
/// and WebDriverAgent aborts when it cannot listen (seen on hardware: "Unable to start web server
/// on port"). Xenon's other runners listen elsewhere (input runner 8200, iOS agent 8300), and a
/// new runner ends an older one of its own bundle when it launches. Another WebDriverAgent left
/// running on the phone (Appium's own also defaults to 8100) is not ended, so a runner that cannot
/// listen is started again on the next port, up to [`DEVICE_PORT_TRIES`] ports. That other one
/// answers `/status` as ours would, so a start is ready only once its own runner has said it is
/// serving ([`serving_on`]).
pub const DEVICE_PORT: u16 = 8100;
/// Never used, but always bound by WebDriverAgent; moves with [`DEVICE_PORT`].
pub const DEVICE_MJPEG_PORT: u16 = 9100;
/// How many device ports from [`DEVICE_PORT`] (and [`DEVICE_MJPEG_PORT`]) a start tries.
pub const DEVICE_PORT_TRIES: u16 = 3;
/// Said by a start whose runner could not listen on its device port.
const PORT_TAKEN: &str = "WebDriverAgent could not listen on its port on the phone";

/// How many runner logs a phone keeps: one per start, so a failed start's log is still there after
/// the next session (a single file per phone was overwritten by the very next start, which left
/// failures such as "failed to initialize for UI testing" with nothing to read).
const KEEP_LOGS: usize = 10;
/// At most this much of a phone's older logs is kept, however few they are.
const KEEP_LOG_BYTES: u64 = 64 * 1024 * 1024;
/// The timestamp in a log's name: sortable, and the same length for every log.
const LOG_STAMP: &str = "%Y%m%dT%H%M%S%.3fZ";

/// A new log for a runner start on `udid` in `dir`, after removing the phone's oldest logs so that
/// at most [`KEEP_LOGS`] remain with it and the older ones hold at most [`KEEP_LOG_BYTES`]. Oldest
/// is by modification time, not the name's timestamp, so a clock stepped back never makes a new
/// log look old. The single log of earlier builds goes too; nothing else in `dir` is touched.
pub fn new_log(dir: &Path, udid: &str, now: chrono::DateTime<chrono::Utc>) -> PathBuf {
    let prefix = format!("xenon-wda-{udid}-");
    let stamp_len = now.format(LOG_STAMP).to_string().len();
    let _ = std::fs::remove_file(dir.join(format!("xenon-wda-{udid}.log")));
    let mut old: Vec<(std::time::SystemTime, String, u64)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(|e| {
            let e = e.ok()?;
            let name = e.file_name().into_string().ok()?;
            let meta = e.metadata().ok()?;
            Some((meta.modified().ok()?, name, meta.len()))
        })
        .filter(|(_, name, _)| {
            name.strip_prefix(&prefix)
                .and_then(|rest| rest.strip_suffix(".log"))
                .is_some_and(|stamp| stamp.len() == stamp_len)
        })
        .collect();
    // Newest first; keep while within both limits, leaving room for the new one.
    old.sort_by(|a, b| (&b.0, &b.1).cmp(&(&a.0, &a.1)));
    // Once one does not fit, everything older goes too.
    let (mut kept, mut bytes, mut full) = (0, 0u64, false);
    for (_, name, len) in &old {
        full = full || kept + 1 >= KEEP_LOGS || bytes + len > KEEP_LOG_BYTES;
        if !full {
            kept += 1;
            bytes += len;
        } else {
            let _ = std::fs::remove_file(dir.join(name));
        }
    }
    dir.join(format!("{prefix}{}.log", now.format(LOG_STAMP)))
}

/// How to start WebDriverAgent on this Node.
#[derive(Debug, Clone)]
pub struct WdaConfig {
    pub xctestrun: PathBuf,
    pub iproxy: String,
}

/// A running WebDriverAgent, reachable at `127.0.0.1:<port>`.
pub struct Wda {
    pub port: u16,
    xcodebuild: ProcessTree,
    iproxy: ProcessTree,
    /// Keeps a profile renewal from replacing the build while this runner runs from it.
    _in_use: Option<crate::renewal::InUse>,
}

/// `xcodebuild` running the runner from `xctestrun` on `udid`, listening on `device_port` and
/// `device_mjpeg_port` on the device.
pub fn xcodebuild_command(
    xctestrun: &Path,
    udid: &str,
    device_port: u16,
    device_mjpeg_port: u16,
) -> Command {
    let mut command = Command::new("xcodebuild");
    command
        .arg("test-without-building")
        .arg("-xctestrun")
        .arg(xctestrun)
        .arg("-destination")
        .arg(format!("id={udid}"))
        .env("USE_PORT", device_port.to_string())
        .env("TEST_RUNNER_USE_PORT", device_port.to_string())
        .env("MJPEG_SERVER_PORT", device_mjpeg_port.to_string())
        .env(
            "TEST_RUNNER_MJPEG_SERVER_PORT",
            device_mjpeg_port.to_string(),
        );
    command
}

/// `iproxy` forwarding `port` on this host to the runner's `device_port` on `udid`.
pub fn iproxy_command(iproxy: &str, udid: &str, port: u16, device_port: u16) -> Command {
    let mut command = Command::new(iproxy);
    command
        .arg(format!("{port}:{device_port}"))
        .args(["-u", udid]);
    command
}

/// The Appium arguments for a session on `wda_url`: `appium:webDriverAgentUrl` merged into any
/// `--default-capabilities` already in `args` (ours wins), so Appium connects to the Node's runner
/// instead of building and launching its own.
pub fn appium_args_with_wda(args: &[String], wda_url: &str) -> Result<Vec<String>> {
    let mut extra = Map::new();
    extra.insert(
        "appium:webDriverAgentUrl".into(),
        Value::String(wda_url.to_string()),
    );
    appium_args_with(args, extra)
}

/// `extra` merged into any `--default-capabilities` already in `args`; `extra` wins.
pub fn appium_args_with(args: &[String], extra: Map<String, Value>) -> Result<Vec<String>> {
    let mut out = Vec::with_capacity(args.len() + 2);
    let mut defaults = Map::new();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let inline = arg.strip_prefix("--default-capabilities=");
        if arg == "--default-capabilities" || inline.is_some() {
            let value = match inline {
                Some(v) => v.to_string(),
                None => iter
                    .next()
                    .context("--default-capabilities in XENON_APPIUM_ARGS has no value")?
                    .clone(),
            };
            match serde_json::from_str::<Value>(&value) {
                Ok(Value::Object(map)) => defaults.extend(map),
                // A file path; Appium would read it, but then two would compete.
                _ => bail!("--default-capabilities in XENON_APPIUM_ARGS must be inline JSON for iOS sessions"),
            }
        } else {
            out.push(arg.clone());
        }
    }
    defaults.extend(extra);
    out.push("--default-capabilities".into());
    out.push(Value::Object(defaults).to_string());
    Ok(out)
}

/// Whether xcodebuild's output says the runner could not listen on its port: WebDriverAgent logs
/// it, then aborts, which xcodebuild reports as the runner's crash.
pub fn port_taken(log: &str) -> bool {
    log.contains("Unable to start web server on port") || log.contains("abort() called")
}

/// Whether the runner xcodebuild started has said, in xcodebuild's output, that its server
/// listens on `device_port`. WebDriverAgent logs this only after it has bound the port, so it is
/// what tells this start's runner from another one answering on that port.
pub fn serving_on(log: &str, device_port: u16) -> bool {
    log.contains(&format!(":{device_port}<-ServerURLHere"))
}

/// Why xcodebuild's output says the phone would not run the runner, if it does. Final: this start
/// will not recover.
pub fn launch_refused(log: &str) -> Option<&'static str> {
    if log.contains("Developer App Certificate is not trusted") {
        return Some("the iPhone does not trust the runner's developer certificate: trust it in Settings, General, VPN & Device Management");
    }
    // iOS asks for the passcode on the phone, for a minute, before a runner may automate; the
    // runner's output never mentions the question, only that the wait ended.
    log.contains("Timed out while enabling automation mode")
        .then_some("the iPhone did not allow UI automation in time: start again and, when it asks for the passcode (\"Enable UI Automation\"), enter it on the phone")
}

/// xcodebuild's output so far. Lossy: it relays the phone's own log lines, and one byte that is
/// not UTF-8 must not hide the rest.
pub fn read_log(log: &Path) -> String {
    String::from_utf8_lossy(&std::fs::read(log).unwrap_or_default()).into_owned()
}

/// Why xcodebuild's output says it is waiting on the phone, if it does.
pub fn waiting_on_the_device(log: &str) -> Option<&'static str> {
    // The only wait seen on hardware so far (iOS 27.2.1, Xcode 26.6).
    (log.contains("Unlock iPhone to Continue") || log.contains("the device is locked"))
        .then_some("the iPhone is locked: unlock it (and turn off auto-lock on lab phones)")
}

/// Wait until the runner `xcodebuild` started, writing to `log`, is the one answering on `port`.
/// A `/status` answer alone is not enough: another WebDriverAgent left running on the phone gives
/// the same one, even while this start's runner is being refused.
async fn wait_ready(
    port: u16,
    device_port: u16,
    xcodebuild: &mut ProcessTree,
    log: &Path,
    limit: Duration,
) -> Result<()> {
    let started = Instant::now();
    let mut answered = false;
    loop {
        if let Ok(r) =
            crate::http::request(port, "GET", "/status", None, Duration::from_secs(2)).await
        {
            if r.status == 200
                && serde_json::from_str::<Value>(&r.body)
                    .map(|v| v["value"]["ready"] == true)
                    .unwrap_or(false)
            {
                if serving_on(&read_log(log), device_port) {
                    return Ok(());
                }
                answered = true;
            }
        }
        if xcodebuild.has_exited() {
            let text = read_log(log);
            if port_taken(&text) {
                bail!("{PORT_TAKEN} ({device_port}); see {}", log.display());
            }
            if let Some(reason) = launch_refused(&text) {
                bail!("{reason}; see {}", log.display());
            }
            bail!(
                "xcodebuild exited before WebDriverAgent was ready (an expired provisioning profile or a locked phone?); see {}",
                log.display()
            );
        }
        // xcodebuild waits without end for an unlock, and a refusal is final: say so now rather
        // than at the timeout.
        let text = read_log(log);
        if let Some(reason) = waiting_on_the_device(&text).or_else(|| launch_refused(&text)) {
            bail!("{reason}; see {}", log.display());
        }
        if started.elapsed() > limit {
            if answered {
                bail!(
                    "something answers on the phone's port {device_port}, but the WebDriverAgent this Node started never said it was serving there (another one may hold the port: restarting the iPhone ends it); see {}",
                    log.display()
                );
            }
            bail!(
                "WebDriverAgent did not start within {} s; see {}",
                limit.as_secs(),
                log.display()
            );
        }
        sleep(Duration::from_millis(500)).await;
    }
}

impl Wda {
    /// Start the runner, reachable on `port` on this host, and wait until it reports ready.
    pub async fn start(config: &WdaConfig, udid: &str, port: u16) -> Result<Wda> {
        let mut offset = 0;
        loop {
            let device_port = DEVICE_PORT + offset;
            match Self::start_on(config, udid, port, device_port, DEVICE_MJPEG_PORT + offset).await
            {
                Err(e)
                    if offset + 1 < DEVICE_PORT_TRIES
                        && e.chain().any(|c| c.to_string().contains(PORT_TAKEN)) =>
                {
                    warn!(
                        udid,
                        device_port, "port taken on the phone; trying the next one"
                    );
                    offset += 1;
                }
                result => return result,
            }
        }
    }

    async fn start_on(
        config: &WdaConfig,
        udid: &str,
        port: u16,
        device_port: u16,
        device_mjpeg_port: u16,
    ) -> Result<Wda> {
        // Waits here while a renewal is rebuilding the runner.
        let in_use = crate::renewal::in_use().await;
        let log = new_log(&std::env::temp_dir(), udid, chrono::Utc::now());
        let log_file = std::fs::File::create(&log)?;
        let mut command =
            xcodebuild_command(&config.xctestrun, udid, device_port, device_mjpeg_port);
        command
            .stdin(Stdio::null())
            .stdout(log_file.try_clone()?)
            .stderr(log_file);
        let mut xcodebuild = ProcessTree::spawn(command, STOP_GRACE)
            .context("starting xcodebuild for WebDriverAgent")?;
        let mut forward = iproxy_command(&config.iproxy, udid, port, device_port);
        forward
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let iproxy = match ProcessTree::spawn(forward, Duration::from_secs(2)) {
            Ok(tree) => tree,
            Err(e) => {
                xcodebuild.stop().await;
                return Err(e).context("starting iproxy (brew install libimobiledevice)");
            }
        };

        let started = Instant::now();
        let ready = wait_ready(port, device_port, &mut xcodebuild, &log, READY_TIMEOUT).await;
        let wda = Wda {
            port,
            xcodebuild,
            iproxy,
            _in_use: Some(in_use),
        };
        match ready {
            Ok(()) => {
                info!(
                    udid,
                    port,
                    ms = started.elapsed().as_millis() as u64,
                    "WebDriverAgent ready"
                );
                Ok(wda)
            }
            Err(e) => {
                wda.stop().await;
                Err(crate::renewal::explain(e, &config.xctestrun))
            }
        }
    }

    /// A runner made of trees a test started.
    #[cfg(test)]
    pub(crate) fn from_trees(port: u16, xcodebuild: ProcessTree, iproxy: ProcessTree) -> Wda {
        Wda {
            port,
            xcodebuild,
            iproxy,
            _in_use: None,
        }
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// Stop the runner and its forward and wait until both have gone.
    pub async fn stop(self) {
        tokio::join!(self.xcodebuild.stop(), self.iproxy.stop());
    }
}

/// Stand-ins for the readiness tests of both iOS runners.
#[cfg(test)]
pub(crate) mod fakes {
    use crate::process_tree::ProcessTree;
    use std::path::Path;
    use std::process::Stdio;
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::process::Command;

    /// A line a real runner logged when its server had started (iOS 27.2.1, Xcode 26.6).
    pub(crate) fn serving_line(port: u16) -> String {
        format!("2026-12-06 06:23:52.514859+0530 WebDriverAgentRunner-Runner[22173:7953075] ServerURLHere->http://192.0.2.1:{port}<-ServerURLHere")
    }

    /// What xcodebuild says when the phone will not launch the runner.
    pub(crate) const UNTRUSTED: &str = "The application could not be launched because the Developer App Certificate is not trusted.";

    /// What a real runner logged when nobody entered the passcode iOS asked for (iOS 27.2.1,
    /// Xcode 27.3). iOS gave up 60 s after the runner started.
    pub(crate) const NO_AUTOMATION: &str = "WebDriverAgentRunner-Runner[21550:9065705] [Default] Failed to initialize for UI testing: Error Domain=com.apple.dt.XCTest.XCTFuture Code=1000 \"Timed out while enabling automation mode.\"";

    /// Something that answers as a ready runner at once, whoever's it is. Its port.
    pub(crate) async fn answering_runner() -> u16 {
        runner_without_a_size(0).await
    }

    /// The same, but its first `empty` answers about the screen size are 0 x 0.
    pub(crate) async fn runner_without_a_size(empty: usize) -> u16 {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let asked = std::sync::Arc::new(AtomicUsize::new(0));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let asked = asked.clone();
                tokio::spawn(async move {
                    let request = whole_request(&mut stream).await;
                    let body = if request.contains("/window/size") {
                        if asked.fetch_add(1, Ordering::SeqCst) < empty {
                            r#"{"value":{"width":0,"height":0}}"#
                        } else {
                            r#"{"value":{"width":390,"height":844}}"#
                        }
                    } else if request.starts_with("POST /session") {
                        r#"{"value":{"sessionId":"s1"}}"#
                    } else {
                        r#"{"value":{"ready":true}}"#
                    };
                    let reply = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(reply.as_bytes()).await;
                });
            }
        });
        port
    }

    /// The request, headers and the body its Content-Length names: closing with bytes unread
    /// would reset the connection under the client.
    async fn whole_request(stream: &mut tokio::net::TcpStream) -> String {
        let mut request = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let text = String::from_utf8_lossy(&request);
            if let Some((head, body)) = text.split_once("\r\n\r\n") {
                let length = head
                    .lines()
                    .find_map(|l| {
                        l.to_ascii_lowercase()
                            .strip_prefix("content-length:")?
                            .trim()
                            .parse()
                            .ok()
                    })
                    .unwrap_or(0);
                if body.len() >= length {
                    return text.into_owned();
                }
            }
            match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return text.into_owned(),
                Ok(n) => request.extend_from_slice(&chunk[..n]),
            }
        }
    }

    /// An xcodebuild that is `script`, with the log it writes to as `$1`.
    pub(crate) fn xcodebuild(script: &str, log: &Path) -> ProcessTree {
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", script, "fake-xcodebuild"])
            .arg(log)
            .stdin(Stdio::null());
        ProcessTree::spawn(command, Duration::from_secs(1)).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::fakes::{answering_runner, serving_line, UNTRUSTED};
    use super::*;

    fn strings(args: &[&str]) -> Vec<String> {
        args.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn adds_the_runner_url_as_a_default_capability() {
        let args = appium_args_with_wda(
            &strings(&["--use-plugins", "xenon-orchestrator"]),
            "http://127.0.0.1:5000",
        )
        .unwrap();
        assert_eq!(
            &args[..2],
            &strings(&["--use-plugins", "xenon-orchestrator"])[..]
        );
        assert_eq!(args[2], "--default-capabilities");
        let caps: Value = serde_json::from_str(&args[3]).unwrap();
        assert_eq!(caps["appium:webDriverAgentUrl"], "http://127.0.0.1:5000");
    }

    #[test]
    fn merges_existing_default_capabilities_in_both_spellings() {
        for args in [
            strings(&[
                "--default-capabilities",
                r#"{"appium:newCommandTimeout":120,"appium:webDriverAgentUrl":"http://x"}"#,
            ]),
            strings(&[r#"--default-capabilities={"appium:newCommandTimeout":120}"#]),
        ] {
            let out = appium_args_with_wda(&args, "http://127.0.0.1:5000").unwrap();
            assert_eq!(
                out.iter()
                    .filter(|a| a.starts_with("--default-capabilities"))
                    .count(),
                1
            );
            let caps: Value = serde_json::from_str(out.last().unwrap()).unwrap();
            assert_eq!(caps["appium:newCommandTimeout"], 120);
            assert_eq!(caps["appium:webDriverAgentUrl"], "http://127.0.0.1:5000");
        }
    }

    #[test]
    fn refuses_default_capabilities_it_cannot_merge() {
        assert!(appium_args_with_wda(
            &strings(&["--default-capabilities", "/etc/caps.json"]),
            "http://127.0.0.1:5000"
        )
        .is_err());
        assert!(appium_args_with_wda(&strings(&["--default-capabilities"]), "http://x").is_err());
    }

    #[test]
    fn recognises_a_locked_phone_in_xcodebuilds_output() {
        let log = "Run Destination Preflight: The destination is not ready.\n\
            Error Domain=com.apple.dt.deviceprep Code=-3 \"Unlock iPhone to Continue\"";
        assert!(waiting_on_the_device(log).unwrap().contains("locked"));
        assert_eq!(
            waiting_on_the_device("Test Suite 'All tests' started"),
            None
        );
    }

    #[test]
    fn says_to_enter_the_passcode_when_ios_would_not_allow_automation() {
        let reason = launch_refused(fakes::NO_AUTOMATION).unwrap();
        assert!(reason.contains("passcode"), "{reason}");
        assert!(!reason.contains("expired"), "{reason}");
        assert_eq!(launch_refused("Running tests..."), None);
    }

    #[test]
    fn runs_the_prebuilt_runner_on_the_device_on_fixed_device_ports() {
        let command = xcodebuild_command(
            Path::new("/w/wda.xctestrun"),
            "00008150-AB",
            DEVICE_PORT,
            DEVICE_MJPEG_PORT,
        );
        let std = command.as_std();
        assert_eq!(std.get_program(), "xcodebuild");
        let args: Vec<_> = std
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            strings(&[
                "test-without-building",
                "-xctestrun",
                "/w/wda.xctestrun",
                "-destination",
                "id=00008150-AB",
            ])
        );
        let envs: std::collections::HashMap<_, _> = std
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.unwrap().to_string_lossy().into_owned(),
                )
            })
            .collect();
        assert_eq!(envs["USE_PORT"], "8100");
        assert_eq!(envs["TEST_RUNNER_USE_PORT"], "8100");
        assert_eq!(envs["MJPEG_SERVER_PORT"], "9100");
        assert_eq!(envs["TEST_RUNNER_MJPEG_SERVER_PORT"], "9100");
    }

    #[test]
    fn forwards_the_hosts_session_port_to_the_runners_fixed_port_on_the_phone() {
        // The host port is whatever was free here; the phone's is always WebDriverAgent's own,
        // since a port free on this host may be taken on the phone.
        let command = iproxy_command("iproxy", "00008150-AB", 51000, DEVICE_PORT);
        let std = command.as_std();
        assert_eq!(std.get_program(), "iproxy");
        let args: Vec<_> = std
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args, strings(&["51000:8100", "-u", "00008150-AB"]));
    }

    #[test]
    fn each_start_gets_its_own_log_and_a_phone_keeps_only_its_newest() {
        use chrono::TimeZone;
        let dir = tempfile::tempdir().unwrap();
        let at = |s: i64| chrono::Utc.timestamp_opt(1_800_000_000 + s, 0).unwrap();
        let legacy = dir.path().join("xenon-wda-00008150-AB.log");
        std::fs::write(&legacy, "").unwrap();
        let other = dir.path().join("xenon-wda-OTHER-20260101T000000.000Z.log");
        let unrelated = dir.path().join("notes.log");
        std::fs::write(&other, "").unwrap();
        std::fs::write(&unrelated, "").unwrap();

        let mut made = Vec::new();
        for s in 0..(KEEP_LOGS as i64 + 3) {
            let log = new_log(dir.path(), "00008150-AB", at(s));
            assert!(!made.contains(&log), "a start reused an earlier log");
            std::fs::write(&log, "").unwrap();
            // Distinct modification times, oldest first, as starts would leave them.
            let mtime = std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(1_000 + s as u64);
            std::fs::File::options()
                .write(true)
                .open(&log)
                .unwrap()
                .set_modified(mtime)
                .unwrap();
            made.push(log);
        }
        assert!(
            !legacy.exists(),
            "the single log of earlier builds is removed"
        );

        let left: Vec<_> = made.iter().filter(|p| p.exists()).cloned().collect();
        assert_eq!(left, made[3..].to_vec(), "the newest {KEEP_LOGS} remain");
        assert!(other.exists(), "another phone's log is left alone");
        assert!(unrelated.exists());
    }

    #[test]
    fn pruning_goes_by_age_on_disk_and_bounds_the_bytes_kept() {
        use chrono::TimeZone;
        let dir = tempfile::tempdir().unwrap();
        let set = |p: &Path, secs: u64, len: u64| {
            let f = std::fs::File::create(p).unwrap();
            f.set_len(len).unwrap();
            f.set_modified(std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(secs))
                .unwrap();
        };
        // Named later (a clock that has since stepped back) but written first.
        let early_named_late = dir
            .path()
            .join("xenon-wda-00008150-AB-20300101T000000.000Z.log");
        let big = dir
            .path()
            .join("xenon-wda-00008150-AB-20260101T000001.000Z.log");
        let newest = dir
            .path()
            .join("xenon-wda-00008150-AB-20260101T000002.000Z.log");
        set(&early_named_late, 1_000, 10);
        set(&big, 2_000, KEEP_LOG_BYTES);
        set(&newest, 3_000, 10);
        new_log(
            dir.path(),
            "00008150-AB",
            chrono::Utc.timestamp_opt(1_800_000_000, 0).unwrap(),
        );
        assert!(newest.exists(), "the newest on disk stays");
        assert!(!big.exists(), "past the byte bound");
        assert!(
            !early_named_late.exists(),
            "older on disk, whatever its name says"
        );
    }

    #[test]
    fn a_runner_that_could_not_listen_is_told_from_other_failures() {
        assert!(port_taken(
            "Test runner will finish with error: Crash: WebDriverAgentRunner-Runner at -[UITestingUITests testRunner]. libsystem_c.dylib: abort() called"
        ));
        assert!(port_taken(
            "Failed to start web server on port 8100 with error Unable to start web server on port 8100"
        ));
        assert!(!port_taken(
            "The test runner failed to initialize for UI testing"
        ));
    }

    /// `wait_ready` for a runner on device port 8100 whose xcodebuild is `script`, while
    /// something already answers on the forward.
    async fn start_beside_another_runner(script: &str, limit: Duration) -> (Result<()>, Duration) {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("runner.log");
        std::fs::write(&log, "").unwrap();
        let port = answering_runner().await;
        let mut xcodebuild = fakes::xcodebuild(script, &log);
        let started = Instant::now();
        let ready = wait_ready(port, 8100, &mut xcodebuild, &log, limit).await;
        let took = started.elapsed();
        xcodebuild.stop().await;
        (ready, took)
    }

    #[tokio::test]
    async fn another_runners_answer_does_not_hide_a_refused_launch() {
        let script = format!("sleep 1; echo '{UNTRUSTED}' >> \"$1\"; exit 65");
        let (ready, _) = start_beside_another_runner(&script, Duration::from_secs(30)).await;
        let error = ready.unwrap_err().to_string();
        assert!(error.contains("does not trust"), "{error}");
    }

    #[tokio::test]
    async fn ready_waits_for_the_runner_this_start_launched_to_say_it_is_serving() {
        let script = format!(
            "sleep 1; echo '{}' >> \"$1\"; exec sleep 300",
            serving_line(8100)
        );
        let (ready, took) = start_beside_another_runner(&script, Duration::from_secs(30)).await;
        ready.unwrap();
        assert!(took >= Duration::from_secs(1), "{took:?}");
    }

    #[tokio::test]
    async fn a_port_another_runner_holds_is_reported_so_the_next_one_is_tried() {
        let script = "sleep 1; echo 'Last attempt to start web server failed: Unable to start web server on port 8100' >> \"$1\"; exit 65";
        let (ready, _) = start_beside_another_runner(script, Duration::from_secs(30)).await;
        let error = ready.unwrap_err().to_string();
        assert!(error.contains(PORT_TAKEN), "{error}");
    }

    #[tokio::test]
    async fn a_refusal_is_named_even_if_xcodebuild_stays_running() {
        let script = format!("echo '{UNTRUSTED}' >> \"$1\"; exec sleep 300");
        let (ready, took) = start_beside_another_runner(&script, Duration::from_secs(30)).await;
        let error = ready.unwrap_err().to_string();
        assert!(error.contains("does not trust"), "{error}");
        assert!(took < Duration::from_secs(10), "{took:?}");
    }

    #[tokio::test]
    async fn a_runner_serving_another_port_is_not_this_one() {
        let script = format!("echo '{}' >> \"$1\"; exec sleep 300", serving_line(8101));
        let (ready, _) = start_beside_another_runner(&script, Duration::from_secs(2)).await;
        let error = ready.unwrap_err().to_string();
        assert!(error.contains("never said it was serving"), "{error}");
    }
}
