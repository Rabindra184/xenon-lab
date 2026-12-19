//! iOS devices on a macOS Node: discovery through `xcrun devicectl`, screen capture through the
//! XenonCapture helper app, and input through the Xenon input runner (docs/adr/0006, 0007).

use crate::device_config::{Orientation, Shown};
use crate::process_tree::ProcessTree;
use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, watch};
use tokio::time::{sleep, timeout};
use tracing::{info, warn};
use xenon_proto::{DeviceType, InputEvent, Platform, ReportedDevice, TouchAction};

// ── Discovery ─────────────────────────────────────────────────────────────────
//
// Through usbmuxd (libimobiledevice's `idevice_id` / `ideviceinfo`), not `xcrun devicectl`:
// polling devicectl makes macOS drop the iPhone's screen-capture device after a few seconds, and
// `ideviceinfo` blocks while a capture runs. So the Node polls only the cheap USB device list and
// reads each device's details once, when it first appears.

#[derive(Debug, Clone, PartialEq)]
struct Facts {
    name: Option<String>,
    os_version: String,
    product_type: Option<String>,
}

static IPADS: std::sync::LazyLock<std::sync::RwLock<std::collections::HashSet<String>>> =
    std::sync::LazyLock::new(Default::default);

/// Whether `udid` was described as an iPad (its product type starts `iPad`).
pub fn is_ipad(udid: &str) -> bool {
    IPADS.read().unwrap().contains(udid)
}

fn note_device_class(udid: &str, facts: &Facts) {
    let ipad = facts
        .product_type
        .as_deref()
        .is_some_and(|t| t.starts_with("iPad"));
    let mut set = IPADS.write().unwrap();
    if ipad {
        set.insert(udid.to_string());
    } else {
        set.remove(udid);
    }
}

/// For tests elsewhere in the crate: treat `udid` as an iPad.
#[cfg(test)]
pub fn mark_ipad_for_test(udid: &str) {
    IPADS.write().unwrap().insert(udid.to_string());
}

const IOS_TOOL_TIMEOUT: Duration = Duration::from_secs(10);

async fn run(program: &str, args: &[&str]) -> Option<String> {
    let output = timeout(
        IOS_TOOL_TIMEOUT,
        Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// UDIDs of the iOS devices on USB, from `idevice_id -l`.
pub fn parse_udids(output: &str) -> Vec<String> {
    let mut udids: Vec<String> = output
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        .map(String::from)
        .collect();
    udids.sort();
    udids.dedup();
    udids
}

/// None until the device trusts this host: lockdown refuses to answer before that.
async fn describe(udid: &str) -> Option<Facts> {
    let key = |k: &'static str| async move { run("ideviceinfo", &["-u", udid, "-k", k]).await };
    let os_version = key("ProductVersion").await.filter(|v| !v.is_empty())?;
    Some(Facts {
        name: key("DeviceName").await.filter(|v| !v.is_empty()),
        os_version,
        product_type: key("ProductType").await.filter(|v| !v.is_empty()),
    })
}

fn to_reported(udid: &str, facts: Option<&Facts>) -> ReportedDevice {
    ReportedDevice {
        udid: udid.to_string(),
        platform: Platform::Ios,
        os_version: facts.map(|f| f.os_version.clone()).unwrap_or_default(),
        model: facts.and_then(|f| f.product_type.clone()),
        // Only Apple makes iOS devices; known before the device is described.
        manufacturer: Some("Apple".into()),
        name: facts.and_then(|f| f.name.clone()),
        device_type: Some(DeviceType::Real),
        // A device that has not trusted this Mac is visible but cannot be used.
        ready: facts.is_some(),
        not_ready_reason: None,
        audio: None,
        capabilities: None,
    }
}

/// What discovery should list: the phones `idevice_id` sees, and those listed last time that it
/// does not see while their USB gate is held. A capture closing or opening re-enumerates a phone
/// on purpose (`ios_usb.rs`), so it vanishes from usbmuxd for a moment; reporting that told the
/// Hub the phone was unplugged, and a cleanup could succeed on a phone shown as disconnected. A
/// phone really unplugged is dropped once the hold ends.
pub fn listed(seen: Vec<String>, before: &[String], held: impl Fn(&str) -> bool) -> Vec<String> {
    let mut udids = seen;
    for udid in before {
        if !udids.contains(udid) && held(udid) {
            udids.push(udid.clone());
        }
    }
    udids.sort();
    udids
}

/// Keep `inventory` equal to the USB-connected iOS devices, for as long as the Node runs.
pub async fn discover(inventory: watch::Sender<Vec<ReportedDevice>>) {
    let mut known: std::collections::HashMap<String, Facts> = std::collections::HashMap::new();
    let mut warned = false;
    let mut before: Vec<String> = Vec::new();
    loop {
        match run("idevice_id", &["-l"]).await {
            Some(output) => {
                warned = false;
                let udids = listed(parse_udids(&output), &before, |udid| {
                    crate::ios_usb::GATE.held(udid)
                });
                before = udids.clone();
                known.retain(|udid, _| udids.contains(udid));
                for udid in &udids {
                    if !known.contains_key(udid) {
                        if let Some(facts) = describe(udid).await {
                            info!(udid, model = ?facts.product_type, os = facts.os_version, "iOS device attached");
                            note_device_class(udid, &facts);
                            known.insert(udid.clone(), facts);
                        }
                    }
                }
                let devices: Vec<ReportedDevice> =
                    udids.iter().map(|u| to_reported(u, known.get(u))).collect();
                inventory.send_if_modified(|current| {
                    let changed = *current != devices;
                    *current = devices;
                    changed
                });
            }
            None if !warned => {
                warn!("cannot list iOS devices: install libimobiledevice (brew install libimobiledevice)");
                warned = true;
            }
            None => {}
        }
        sleep(Duration::from_secs(3)).await;
    }
}

// ── Screen capture ───────────────────────────────────────────────────────────

pub struct Capture {
    /// Taken by the stream's frame reader.
    pub video: Option<TcpStream>,
    pub width: u32,
    pub height: u32,
    /// `open -W`; the helper itself exits when its connection closes.
    _launcher: Child,
    _open: OpenCapture,
    /// After `_open`, so the count is already down when the helper is told to stop.
    _helper: HelperStop,
}

/// Stops the helper this Node launched, found by the token only that launch carries. Killing
/// `open` does not reach it (LaunchServices started it, not `open`), and it used to find out
/// that its stream was over only by failing to write a frame: one waiting for a device, for
/// camera permission or for frames that never came stayed for good, holding the phone's capture
/// device. The helper also watches its connection now; this covers one that never connected.
struct HelperStop {
    token: String,
}

/// What `pkill -f` matches: the helper's `serve` command line with this launch's token.
fn helper_pattern(token: &str) -> String {
    format!("xenon-ios-capture serve .*--token {token}( |$)")
}

impl Drop for HelperStop {
    fn drop(&mut self) {
        let pattern = helper_pattern(&self.token);
        // Off the runtime: a drop must not block it, and the child has to be reaped.
        std::thread::spawn(move || {
            let _ = std::process::Command::new("pkill")
                .args(["-TERM", "-f", &pattern])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        });
    }
}

/// Captures running per iPhone, viewers' and recordings' alike. Only the first to open and the
/// last to close re-enumerate the phone (`ios_usb.rs`), so the recorder asks this.
static OPEN_CAPTURES: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<String, usize>>,
> = std::sync::LazyLock::new(Default::default);

/// How many captures of the iPhone are running now (from their first frame until dropped).
pub fn captures_open(udid: &str) -> usize {
    OPEN_CAPTURES
        .lock()
        .unwrap()
        .get(udid)
        .copied()
        .unwrap_or(0)
}

struct OpenCapture {
    udid: String,
    /// Hold the `ios_usb` gate when this is the phone's last capture to close.
    guard: bool,
}

/// Counts as a running capture of the iPhone until dropped, for tests.
#[cfg(test)]
pub(crate) fn capture_open_for_test(udid: &str) -> impl Drop {
    OpenCapture::new(udid)
}

impl OpenCapture {
    fn new(udid: &str) -> Self {
        *OPEN_CAPTURES
            .lock()
            .unwrap()
            .entry(udid.to_string())
            .or_default() += 1;
        OpenCapture {
            udid: udid.to_string(),
            guard: false,
        }
    }

    /// Count this capture out; true when it was the phone's last.
    fn close(&self) -> bool {
        let mut open = OPEN_CAPTURES.lock().unwrap();
        let Some(n) = open.get_mut(&self.udid) else {
            return false;
        };
        *n = n.saturating_sub(1);
        if *n == 0 {
            open.remove(&self.udid);
            return true;
        }
        false
    }
}

impl Drop for OpenCapture {
    fn drop(&mut self) {
        // Decided under the count's lock, so two captures closing together cannot both think
        // another is still open.
        if self.close() && self.guard {
            crate::ios_usb::guard_after_last_capture(&self.udid);
        }
    }
}

impl Capture {
    /// When this capture is dropped as the phone's last, hold the `ios_usb` gate through the
    /// re-enumerations that follow. Viewer streams and the lease's held capture ask for it; a
    /// recording waits them out itself.
    pub fn guard_last_close(&mut self) {
        self._open.guard = true;
    }
}

fn helper_binary(app: &Path) -> PathBuf {
    app.join("Contents/MacOS/xenon-ios-capture")
}

pub async fn start_capture(
    app: &Path,
    udid: &str,
    device_name: Option<&str>,
    max_size: u32,
) -> Result<Capture> {
    if !helper_binary(app).exists() {
        bail!(
            "iOS capture helper not found at {} (build native/ios-capture)",
            app.display()
        );
    }
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let token = format!("{:x}{:x}", nanos, std::process::id());
    let log = std::env::temp_dir().join(format!("xenon-capture-{udid}.log"));

    // Through LaunchServices, so the helper is its own app with its own camera permission.
    let launcher = Command::new("open")
        .args(["-n", "-g", "-W"])
        .arg(app)
        .arg("--stderr")
        .arg(&log)
        // The helper picks the capture device by name itself; see its main.swift.
        .args([
            "--args",
            "serve",
            "--device-name",
            device_name.unwrap_or("iPhone"),
        ])
        .args(["--connect", &format!("127.0.0.1:{port}"), "--token", &token])
        .args(["--max-size", &max_size.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("launching the capture helper")?;
    // From here every way out, a failed start included, stops the helper.
    let helper = HelperStop {
        token: token.clone(),
    };

    // Generous: the first run on a host waits for an operator to allow camera access.
    let (stream, _) = timeout(Duration::from_secs(45), listener.accept())
        .await
        .map_err(|_| anyhow!("capture helper did not connect; see {}", log.display()))??;
    stream.set_nodelay(true)?;
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    timeout(Duration::from_secs(5), reader.read_line(&mut line)).await??;
    if line.trim_end() != token {
        bail!("unexpected connection on the capture port");
    }
    // The helper sends the codec meta once the first frame shows the device's size.
    let mut meta = [0u8; 12];
    timeout(Duration::from_secs(20), reader.read_exact(&mut meta))
        .await
        // The cause first, for whoever opened the stream: a locked iPhone with its screen off
        // lets a capture start and then sends no picture (measured 2026-12-05). The helper's
        // log is for the Node's operator.
        .map_err(|_| {
            anyhow!(
                "the iPhone sent no picture: its screen is probably locked or off, so unlock it \
                 and try again (capture helper log on the Node: {})",
                log.display()
            )
        })??;
    if &meta[..4] != b"h264" {
        bail!("capture helper sent an unexpected header");
    }
    let width = u32::from_be_bytes(meta[4..8].try_into()?);
    let height = u32::from_be_bytes(meta[8..12].try_into()?);
    if !reader.buffer().is_empty() {
        bail!("capture helper sent frames before its header was read");
    }
    Ok(Capture {
        video: Some(reader.into_inner()),
        width,
        height,
        _launcher: launcher,
        _open: OpenCapture::new(udid),
        _helper: helper,
    })
}

// ── Input runner ─────────────────────────────────────────────────────────────

/// One HTTP request to the input runner; it answers in a few milliseconds.
async fn http(port: u16, method: &str, path: &str, body: Option<Value>) -> Result<(u16, Value)> {
    let body = body.map(|b| b.to_string());
    let response =
        crate::http::request(port, method, path, body.as_deref(), Duration::from_secs(20)).await?;
    Ok((
        response.status,
        serde_json::from_str(&response.body).unwrap_or(Value::Null),
    ))
}

/// xcodebuild needs a moment after SIGTERM to end its test session on the device.
const RUNNER_STOP_GRACE: Duration = Duration::from_secs(10);
/// The input runner's ports on the phone (and its MJPEG server's, one up). Fixed, like
/// WebDriverAgent's (`wda::DEVICE_PORT`, 8100), so that neither depends on which ports are free
/// on this host, and clear of the iOS agent's 8300.
pub const INPUT_DEVICE_PORT: u16 = 8200;
const IPROXY_STOP_GRACE: Duration = Duration::from_secs(2);
/// How long a runner may take to answer; it is usually ready in 5–10 s.
const READY_TIMEOUT: Duration = Duration::from_secs(120);
/// How long a runner that serves may take to say the screen size.
const SIZE_TIMEOUT: Duration = Duration::from_secs(15);
/// How long a stopped app may take to be reported as not running.
const TERMINATE_TIMEOUT: Duration = Duration::from_secs(10);

/// WebDriverAgent's answer when the app in front keeps its own orientation.
const ROTATION_REFUSED: &str = "Unable To Rotate Device";

/// What a `GET /orientation` reply says. Upside-down and the left/right variants are not one of
/// the two the Hub asks about.
fn shown_orientation(reply: &Value) -> Shown {
    match reply["value"].as_str() {
        Some("PORTRAIT") => Shown::Portrait,
        Some("LANDSCAPE") => Shown::Landscape,
        _ => Shown::Unknown,
    }
}

/// The PNG in a WebDriver screenshot reply: base64 in `value`.
fn png_from_reply(status: u16, body: &str) -> Result<Vec<u8>> {
    use base64::Engine;
    let reply: Value = serde_json::from_str(body).context("the runner's reply is not JSON")?;
    let Some(encoded) = reply["value"].as_str().filter(|_| status == 200) else {
        let message = reply["value"]["message"].as_str().unwrap_or("no image");
        bail!("input runner screenshot answered {status}: {message}");
    };
    let png = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .context("the runner's screenshot is not base64")?;
    if !png.starts_with(b"\x89PNG\r\n\x1a\n") {
        bail!("the runner's screenshot is not a PNG");
    }
    Ok(png)
}

/// The log of one input runner start: a new file, never the earlier one truncated. An earlier
/// start's xcodebuild may still be on its way out, and its serving line must not count for this.
fn new_runner_log(log: &Path) -> std::io::Result<std::fs::File> {
    let _ = std::fs::remove_file(log);
    std::fs::File::create(log)
}

/// The Xenon input runner (a second XCTest runner, not Appium's WebDriverAgent) on one device.
///
/// `xcodebuild` and `iproxy` each run as a [`ProcessTree`], so they end with the runner however
/// it goes: [`InputRunner::stop`], a drop (the trees' watchdogs then do the stopping), or the Node
/// being killed outright (constitution rule 14). `kill_on_drop` covered only the drop.
pub struct InputRunner {
    port: u16,
    /// Screen size in points, the unit the runner's gestures use.
    pub points: (f64, f64),
    /// The runner's WebDriver session, for the routes that need one (screenshots, landscape
    /// touches); opened again if it is gone.
    session: std::sync::Mutex<String>,
    xcodebuild: ProcessTree,
    iproxy: ProcessTree,
    /// Keeps a profile renewal from replacing the build while this runner runs from it.
    _in_use: Option<crate::renewal::InUse>,
}

impl InputRunner {
    pub async fn start(xctestrun: &Path, udid: &str, port: u16) -> Result<InputRunner> {
        // Waits here while a renewal is rebuilding the runner.
        let in_use = crate::renewal::in_use().await;
        let log = std::env::temp_dir().join(format!("xenon-input-runner-{udid}.log"));
        let log_file = new_runner_log(&log)?;
        let mut command = Command::new("xcodebuild");
        command
            .arg("test-without-building")
            .arg("-xctestrun")
            .arg(xctestrun)
            .arg("-destination")
            .arg(format!("id={udid}"))
            .env("TEST_RUNNER_USE_PORT", INPUT_DEVICE_PORT.to_string())
            .env(
                "TEST_RUNNER_MJPEG_SERVER_PORT",
                (INPUT_DEVICE_PORT + 1).to_string(),
            )
            .stdin(Stdio::null())
            .stdout(log_file.try_clone()?)
            .stderr(log_file);
        let xcodebuild = ProcessTree::spawn(command, RUNNER_STOP_GRACE)
            .context("starting xcodebuild for the input runner")?;
        let mut forward = Command::new("iproxy");
        forward
            .arg(format!("{port}:{INPUT_DEVICE_PORT}"))
            .args(["-u", udid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let iproxy = match ProcessTree::spawn(forward, IPROXY_STOP_GRACE) {
            Ok(tree) => tree,
            Err(e) => {
                xcodebuild.stop().await;
                return Err(e).context("starting iproxy (brew install libimobiledevice)");
            }
        };
        let mut runner = InputRunner {
            port,
            points: (0.0, 0.0),
            session: std::sync::Mutex::new(String::new()),
            xcodebuild,
            iproxy,
            _in_use: Some(in_use),
        };
        let started = Instant::now();
        match runner.wait_ready(&log, READY_TIMEOUT).await {
            Ok((points, session)) => {
                runner.points = points;
                runner.session = std::sync::Mutex::new(session);
            }
            Err(e) => {
                runner.stop().await;
                return Err(crate::renewal::explain(e, xctestrun));
            }
        }
        info!(
            udid,
            port,
            width = runner.points.0,
            height = runner.points.1,
            ms = started.elapsed().as_millis() as u64,
            "input runner ready"
        );
        Ok(runner)
    }

    /// Wait for this start's runner to answer, open its session and read the screen size in
    /// points. An answer counts only once xcodebuild's output says that runner is serving: another
    /// one left running on the phone answers the same way.
    /// Gives up at once when xcodebuild has exited or says it is waiting for the phone to be
    /// unlocked, rather than after `limit`: both happen whenever a weekly team profile expires or
    /// a lab phone locks.
    async fn wait_ready(&mut self, log: &Path, limit: Duration) -> Result<((f64, f64), String)> {
        let port = self.port;
        let started = Instant::now();
        let mut answered = false;
        loop {
            if let Ok((200, status)) = http(port, "GET", "/status", None).await {
                if status["value"]["ready"] == true {
                    if crate::wda::serving_on(&crate::wda::read_log(log), INPUT_DEVICE_PORT) {
                        break;
                    }
                    answered = true;
                }
            }
            if self.xcodebuild.has_exited() {
                let text = crate::wda::read_log(log);
                if crate::wda::port_taken(&text) {
                    bail!(
                        "the input runner could not listen on its port on the phone ({INPUT_DEVICE_PORT}); see {}",
                        log.display()
                    );
                }
                if let Some(reason) = crate::wda::launch_refused(&text) {
                    bail!("{reason}; see {}", log.display());
                }
                bail!(
                    "xcodebuild exited before the input runner was ready (an expired provisioning profile or a locked phone?); see {}",
                    log.display()
                );
            }
            let text = crate::wda::read_log(log);
            if let Some(reason) = crate::wda::waiting_on_the_device(&text)
                .or_else(|| crate::wda::launch_refused(&text))
            {
                bail!("{reason}; see {}", log.display());
            }
            if started.elapsed() > limit {
                if answered {
                    bail!(
                        "something answers on the phone's port {INPUT_DEVICE_PORT}, but the input runner this Node started never said it was serving there (another one may hold the port: restarting the iPhone ends it); see {}",
                        log.display()
                    );
                }
                bail!(
                    "input runner did not start within {} s; see {}",
                    limit.as_secs(),
                    log.display()
                );
            }
            sleep(Duration::from_millis(500)).await;
        }
        let (_, session) = http(
            port,
            "POST",
            "/session",
            Some(json!({ "capabilities": { "alwaysMatch": {} } })),
        )
        .await?;
        let id = session["sessionId"]
            .as_str()
            .or_else(|| session["value"]["sessionId"].as_str());
        let id = id.ok_or_else(|| anyhow!("input runner did not create a session"))?;
        let points = self.screen_size(id, SIZE_TIMEOUT).await?;
        Ok((points, id.to_string()))
    }

    /// The screen size in points. A runner that has only just started can answer 0 x 0 (seen on a
    /// real iPhone18,2, iOS 27.2.1), so it is asked again for up to `limit`. Giving up on the
    /// first such answer failed cleanups and quarantined the phone.
    async fn screen_size(&mut self, session: &str, limit: Duration) -> Result<(f64, f64)> {
        let until = Instant::now() + limit;
        let path = format!("/session/{session}/window/size");
        loop {
            let answer = match http(self.port, "GET", &path, None).await {
                Ok((status, size)) => {
                    let value = &size["value"];
                    let points = (
                        value["width"].as_f64().unwrap_or(0.0),
                        value["height"].as_f64().unwrap_or(0.0),
                    );
                    if points.0 > 0.0 && points.1 > 0.0 {
                        return Ok(points);
                    }
                    // An error's `value` also holds a long stack trace; its message is enough.
                    let said = match value["message"].as_str() {
                        Some(message) => message.to_string(),
                        None => value.to_string(),
                    };
                    format!("{status} {}", said.chars().take(200).collect::<String>())
                }
                Err(e) => format!("{e:#}"),
            };
            if self.xcodebuild.has_exited() || Instant::now() >= until {
                bail!("input runner reported no screen size; its last answer: {answer}");
            }
            sleep(Duration::from_millis(250)).await;
        }
    }

    /// A runner made of trees a test started.
    #[cfg(test)]
    fn from_trees(xcodebuild: ProcessTree, iproxy: ProcessTree) -> InputRunner {
        InputRunner {
            port: 0,
            points: (1.0, 1.0),
            session: std::sync::Mutex::new(String::new()),
            xcodebuild,
            iproxy,
            _in_use: None,
        }
    }

    #[cfg(test)]
    fn on_port(mut self, port: u16) -> InputRunner {
        self.port = port;
        self
    }

    /// Stop xcodebuild and the forward, and wait until both trees have gone.
    pub async fn stop(self) {
        tokio::join!(self.xcodebuild.stop(), self.iproxy.stop());
    }

    /// The screen as a PNG at the device's full resolution. Through the runner's session: this
    /// WebDriverAgent fork answers the sessionless `/screenshot` with a JPEG of its own, while the
    /// session route gives the stock PNG.
    pub async fn screenshot(&self) -> Result<Vec<u8>> {
        let response = crate::http::request(
            self.port,
            "GET",
            &format!("/session/{}/screenshot", self.session.lock().unwrap()),
            None,
            Duration::from_secs(20),
        )
        .await?;
        png_from_reply(response.status, &response.body)
    }

    /// Press the Home button.
    pub async fn home(&self) -> Result<()> {
        self.post("/wda/homescreen", json!({})).await
    }

    /// Stop an app, and do not return before the device says it has stopped: cleanup wipes the
    /// app's data next, and a running app would keep its preferences and memory.
    pub async fn terminate(&self, bundle_id: &str) -> Result<()> {
        let app = json!({ "bundleId": bundle_id });
        self.post("/wda/apps/terminate", app.clone()).await?;
        let started = Instant::now();
        loop {
            // XCUIApplicationState: 1 is "not running" (also what an unknown id gets).
            let state = self.session_call("/wda/apps/state", app.clone()).await?;
            if state["value"] == 1 {
                return Ok(());
            }
            if started.elapsed() > TERMINATE_TIMEOUT {
                bail!("{bundle_id} is still running (state {})", state["value"]);
            }
            sleep(Duration::from_millis(250)).await;
        }
    }

    /// Rotate the screen through WebDriverAgent's session route and say what it then shows.
    /// An app in front that does not follow (Settings, portrait only) makes WebDriverAgent
    /// answer `Unable To Rotate Device` in `value.message`: the request was made, so that is
    /// read back, not an error. Any other refusal is one; a read-back that fails is `Unknown`,
    /// never a guess.
    pub async fn set_orientation(&self, to: Orientation) -> Result<Shown> {
        let (status, reply) = self
            .session_raw(
                "POST",
                "/orientation",
                Some(json!({ "orientation": to.webdriver() })),
            )
            .await?;
        if status != 200 && reply["value"]["message"] != ROTATION_REFUSED {
            bail!("input runner /orientation answered {status}: {reply}");
        }
        Ok(self
            .session_get("/orientation")
            .await
            .map(|reply| shown_orientation(&reply))
            .unwrap_or(Shown::Unknown))
    }

    async fn session_post(&self, path: &str, body: Value) -> Result<()> {
        self.session_call(path, body).await.map(|_| ())
    }

    /// POST to one of the session's routes; if the session is gone, open a new one and retry.
    async fn session_call(&self, path: &str, body: Value) -> Result<Value> {
        self.session_request("POST", path, Some(body)).await
    }

    /// GET one of the session's routes, reopening the session as `session_call` does.
    async fn session_get(&self, path: &str) -> Result<Value> {
        self.session_request("GET", path, None).await
    }

    async fn session_request(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value> {
        let (status, reply) = self.session_raw(method, path, body).await?;
        if status != 200 {
            bail!("input runner {path} answered {status}: {reply}");
        }
        Ok(reply)
    }

    /// One call to a session route: its status and parsed reply. A 404 means the session is
    /// gone, so a new one is opened and the call made once more.
    async fn session_raw(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Result<(u16, Value)> {
        for attempt in 0..2 {
            let id = self.session.lock().unwrap().clone();
            let (status, reply) = http(
                self.port,
                method,
                &format!("/session/{id}{path}"),
                body.clone(),
            )
            .await?;
            if status != 404 || attempt > 0 {
                return Ok((status, reply));
            }
            let (_, opened) = http(
                self.port,
                "POST",
                "/session",
                Some(json!({ "capabilities": { "alwaysMatch": {} } })),
            )
            .await?;
            let new = opened["sessionId"]
                .as_str()
                .or_else(|| opened["value"]["sessionId"].as_str())
                .ok_or_else(|| anyhow!("input runner did not create a session"))?;
            *self.session.lock().unwrap() = new.to_string();
        }
        unreachable!("the loop returns or fails")
    }

    async fn post(&self, path: &str, body: Value) -> Result<()> {
        let (status, reply) = http(self.port, "POST", path, Some(body)).await?;
        if status != 200 {
            bail!("input runner {path} answered {status}: {reply}");
        }
        Ok(())
    }
}

/// Offer `runner` to a stream's input task through `tx` until the task ends (the last receiver
/// is dropped), then stop it and wait. If someone else still holds the runner then (a cleanup
/// pressing Home), the runner stops when that last handle drops, through its trees' watchdogs.
pub async fn serve_until_unused(
    tx: watch::Sender<Option<std::sync::Arc<InputRunner>>>,
    runner: std::sync::Arc<InputRunner>,
) {
    if tx.send(Some(runner.clone())).is_ok() {
        tx.closed().await;
    }
    // The channel holds a handle too.
    drop(tx);
    if let Ok(runner) = std::sync::Arc::try_unwrap(runner) {
        runner.stop().await;
    }
}

/// What a finished gesture becomes on iOS. The runner takes whole gestures, not a live stream
/// of touches, so a drag is sent when the finger lifts.
#[derive(Debug, Clone, PartialEq)]
pub enum Gesture {
    Tap {
        x: f64,
        y: f64,
    },
    Hold {
        x: f64,
        y: f64,
        seconds: f64,
    },
    Swipe {
        from: (f64, f64),
        to: (f64, f64),
        seconds: f64,
    },
}

/// Collects touch events (in points) into gestures.
#[derive(Debug, Default)]
pub struct GestureBuilder {
    down: Option<((f64, f64), Instant)>,
    last: (f64, f64),
}

impl GestureBuilder {
    pub fn touch(&mut self, action: TouchAction, at: (f64, f64), now: Instant) -> Option<Gesture> {
        match action {
            TouchAction::Down => {
                self.down = Some((at, now));
                self.last = at;
                None
            }
            TouchAction::Move => {
                self.last = at;
                None
            }
            TouchAction::Up => {
                let (from, started) = self.down.take()?;
                let to = at;
                let seconds = now.duration_since(started).as_secs_f64();
                let distance = ((to.0 - from.0).powi(2) + (to.1 - from.1).powi(2)).sqrt();
                Some(if distance < 10.0 {
                    if seconds < 0.5 {
                        Gesture::Tap {
                            x: from.0,
                            y: from.1,
                        }
                    } else {
                        Gesture::Hold {
                            x: from.0,
                            y: from.1,
                            seconds: seconds.min(5.0),
                        }
                    }
                } else {
                    Gesture::Swipe {
                        from,
                        to,
                        seconds: seconds.clamp(0.05, 1.0),
                    }
                })
            }
        }
    }
}

// Android key codes the dashboard sends.
const KEY_HOME: u32 = 3;
const KEY_APP_SWITCHER: u32 = 187;

/// Where a point of the stream lands on the device, and through which routes (XEN-044).
///
/// The runner's fast routes (`/wda/tap`, ...) synthesize touches in the screen's own portrait
/// coordinates, whichever way the content is turned, and the runner cannot say which way a
/// landscape phone is turned: it named both directions `LANDSCAPE` on an iPhone 17 Pro Max
/// (iOS 27.2.1), where they need opposite mappings. So a portrait stream uses the fast routes in
/// portrait points, and a landscape stream uses the session's coordinate routes, which XCTest
/// resolves in the app's own coordinates either way round (slower: about 1.2 s a tap).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Placement {
    pub at: (f64, f64),
    pub landscape: bool,
}

/// `points` is the screen size in points, either way round.
pub fn place(frame: (u32, u32), at: (f64, f64), points: (f64, f64)) -> Placement {
    let landscape = frame.0 > frame.1;
    let (short, long) = (points.0.min(points.1), points.0.max(points.1));
    let (w, h) = if landscape {
        (long, short)
    } else {
        (short, long)
    };
    let fx = (at.0 / frame.0.max(1) as f64).clamp(0.0, 1.0);
    let fy = (at.1 / frame.1.max(1) as f64).clamp(0.0, 1.0);
    Placement {
        at: ((w * fx).clamp(0.0, w - 1.0), (h * fy).clamp(0.0, h - 1.0)),
        landscape,
    }
}

/// Apply input to an iOS device for one stream. Runs in its own task so a slow runner never
/// holds up video. Events that arrive before the runner is ready are dropped with a warning.
/// `frame` is the stream's current frame size, which changes when the device turns.
pub async fn input_task(
    runner: watch::Receiver<Option<std::sync::Arc<InputRunner>>>,
    frame: std::sync::Arc<std::sync::Mutex<(u32, u32)>>,
    mut events: mpsc::Receiver<InputEvent>,
    udid: String,
) {
    let mut gestures = GestureBuilder::default();
    let mut warned = false;
    // Fixed when a touch starts, so one gesture goes one way throughout.
    let mut landscape = false;
    while let Some(event) = events.recv().await {
        let Some(runner) = runner.borrow().clone() else {
            if !warned {
                warn!(
                    udid,
                    "input ignored: the iOS input runner is not ready (or not configured)"
                );
                warned = true;
            }
            continue;
        };
        let size = *frame.lock().unwrap();
        let result = match event {
            InputEvent::Touch { action, x, y } => {
                let placed = place(size, (x, y), runner.points);
                if action == TouchAction::Down {
                    landscape = placed.landscape;
                }
                match (gestures.touch(action, placed.at, Instant::now()), landscape) {
                    (Some(Gesture::Tap { x, y }), false) => runner.post("/wda/tap", json!({ "x": x, "y": y })).await,
                    (Some(Gesture::Tap { x, y }), true) => {
                        runner.session_post("/wda/tap", json!({ "x": x, "y": y })).await
                    }
                    (Some(Gesture::Hold { x, y, seconds }), false) => {
                        runner.post("/wda/touchAndHold", json!({ "x": x, "y": y, "duration": seconds })).await
                    }
                    (Some(Gesture::Hold { x, y, seconds }), true) => {
                        runner
                            .session_post("/wda/touchAndHold", json!({ "x": x, "y": y, "duration": seconds }))
                            .await
                    }
                    (Some(Gesture::Swipe { from, to, seconds }), false) => {
                        runner
                            .post(
                                "/wda/swipe",
                                json!({ "startX": from.0, "startY": from.1, "endX": to.0, "endY": to.1, "delay": seconds }),
                            )
                            .await
                    }
                    (Some(Gesture::Swipe { from, to, seconds }), true) => {
                        runner
                            .session_post(
                                "/wda/dragfromtoforduration",
                                json!({ "fromX": from.0, "fromY": from.1, "toX": to.0, "toY": to.1, "duration": seconds }),
                            )
                            .await
                    }
                    (None, _) => Ok(()),
                }
            }
            InputEvent::Key { keycode: KEY_HOME } => {
                runner.post("/wda/homescreen", json!({})).await
            }
            InputEvent::Key {
                keycode: KEY_APP_SWITCHER,
            } => {
                runner
                    .post(
                        "/wda/appSwitcher",
                        json!({ "screenWidth": runner.points.0, "screenHeight": runner.points.1 }),
                    )
                    .await
            }
            InputEvent::Key { .. } => Ok(()), // no iOS equivalent (Back, Enter, ...)
            // Not offered on iOS (no screen.scroll or screen.paste).
            InputEvent::Scroll { .. } | InputEvent::Paste { .. } => Ok(()),
            InputEvent::Text { text } => runner.post("/wda/type", json!({ "text": text })).await,
        };
        if let Err(e) = result {
            warn!(udid, error = %e, "iOS input failed");
        }
    }
}

/// Input on a simulator's stream (docs/adr/0039), through the WebDriverAgent of the Appium
/// session running on it: XCUITest's own build, so every gesture goes through its session.
/// Stream pixels are mapped to the screen's points as on an iPhone.
pub async fn simulator_input_task(
    wda_port: u16,
    frame: std::sync::Arc<std::sync::Mutex<(u32, u32)>>,
    mut events: mpsc::Receiver<InputEvent>,
    udid: String,
) {
    let mut gestures = GestureBuilder::default();
    let mut session: Option<(String, (f64, f64))> = None;
    while let Some(event) = events.recv().await {
        if session.is_none() {
            session = wda_session(wda_port).await.ok();
        }
        let Some((sid, points)) = session.clone() else {
            warn!(
                udid,
                "input ignored: the session's WebDriverAgent is not answering"
            );
            continue;
        };
        let call = |path: &str, body: Value| {
            let path = format!("/session/{sid}{path}");
            async move {
                let (status, reply) = http(wda_port, "POST", &path, Some(body)).await?;
                if status != 200 {
                    bail!("WebDriverAgent {path} answered {status}: {reply}");
                }
                Ok(())
            }
        };
        let size = *frame.lock().unwrap();
        let result = match event {
            InputEvent::Touch { action, x, y } => {
                let placed = place(size, (x, y), points);
                match gestures.touch(action, placed.at, Instant::now()) {
                    Some(Gesture::Tap { x, y }) => call("/wda/tap", json!({ "x": x, "y": y })).await,
                    Some(Gesture::Hold { x, y, seconds }) => {
                        call("/wda/touchAndHold", json!({ "x": x, "y": y, "duration": seconds })).await
                    }
                    Some(Gesture::Swipe { from, to, seconds }) => {
                        call(
                            "/wda/dragfromtoforduration",
                            json!({ "fromX": from.0, "fromY": from.1, "toX": to.0, "toY": to.1, "duration": seconds }),
                        )
                        .await
                    }
                    None => Ok(()),
                }
            }
            InputEvent::Key { keycode: KEY_HOME } => {
                http(wda_port, "POST", "/wda/homescreen", Some(json!({})))
                    .await
                    .map(|_| ())
            }
            InputEvent::Key { .. } => Ok(()),
            InputEvent::Scroll { .. } | InputEvent::Paste { .. } => Ok(()),
            InputEvent::Text { text } => {
                let chars: Vec<String> = text.chars().map(|c| c.to_string()).collect();
                call("/wda/keys", json!({ "value": chars })).await
            }
        };
        if let Err(e) = result {
            warn!(udid, error = %e, "simulator input failed");
            // The session may have been replaced; look it up again on the next event.
            session = None;
        }
    }
}

/// The bundle id in WebDriverAgent's `/wda/activeAppInfo` reply, unless it is one a session's end
/// must leave running: the home screen and the farm's own helpers.
pub fn stoppable_foreground(reply: &Value) -> Option<String> {
    let bundle = reply.get("value")?.get("bundleId")?.as_str()?;
    let stoppable = crate::apps::valid_package_id(xenon_proto::Platform::Ios, bundle)
        && bundle != "com.apple.springboard"
        && !crate::cleanup::is_kept(bundle, &[]);
    stoppable.then(|| bundle.to_string())
}

/// The app in front, as WebDriverAgent on `port` sees it, when a session's end may stop it.
/// Through its session: the sessionless route always answers the home screen.
pub async fn foreground_app(port: u16) -> Result<Option<String>> {
    let (_, status) = http(port, "GET", "/status", None).await?;
    let Some(sid) = status
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    let (_, info) = http(
        port,
        "GET",
        &format!("/session/{sid}/wda/activeAppInfo"),
        None,
    )
    .await?;
    Ok(stoppable_foreground(&info))
}

/// Stop the app an Appium session ran, through that session's WebDriverAgent (on `port`), before
/// Appium is stopped: `bundle` when the Hub named it, else the app in front. Returns what was
/// stopped; nothing when the home screen or a helper is in front.
pub async fn stop_session_app(port: u16, bundle: Option<&str>) -> Result<Option<String>> {
    let bundle = match bundle {
        Some(b) => b.to_string(),
        None => match foreground_app(port).await? {
            Some(b) => b,
            None => return Ok(None),
        },
    };
    // Appium's own WebDriverAgent session while it is open; after a test's quit there is none,
    // and a session of our own, opened on no app, is deleted again.
    let (_, status) = http(port, "GET", "/status", None).await?;
    let held = status
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let sid = match &held {
        Some(sid) => sid.clone(),
        None => {
            let (_, created) = http(
                port,
                "POST",
                "/session",
                Some(json!({ "capabilities": { "alwaysMatch": {} } })),
            )
            .await?;
            created
                .get("sessionId")
                .or_else(|| created.get("value").and_then(|v| v.get("sessionId")))
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow!("WebDriverAgent opened no session"))?
                .to_string()
        }
    };
    let stopped = http(
        port,
        "POST",
        &format!("/session/{sid}/wda/apps/terminate"),
        Some(json!({ "bundleId": bundle })),
    )
    .await;
    if held.is_none() {
        let _ = http(port, "DELETE", &format!("/session/{sid}"), None).await;
    }
    let (code, reply) = stopped?;
    if code >= 400 {
        bail!(
            "WebDriverAgent refused to stop {bundle}: {}",
            reply["value"]
        );
    }
    Ok(Some(bundle))
}

/// The WebDriverAgent's current session id and the screen size in points.
async fn wda_session(port: u16) -> Result<(String, (f64, f64))> {
    let (_, status) = http(port, "GET", "/status", None).await?;
    let sid = status
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("no WebDriverAgent session yet"))?
        .to_string();
    let (_, size) = http(port, "GET", &format!("/session/{sid}/window/size"), None).await?;
    let value = size.get("value").cloned().unwrap_or_default();
    let w = value.get("width").and_then(Value::as_f64).unwrap_or(0.0);
    let h = value.get("height").and_then(Value::as_f64).unwrap_or(0.0);
    if w <= 0.0 || h <= 0.0 {
        bail!("WebDriverAgent did not say the screen size");
    }
    Ok((sid, (w, h)))
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_the_orientation_the_runner_reports_and_guesses_no_other() {
        let read = |v: Value| shown_orientation(&json!({ "value": v }));
        assert_eq!(read(json!("PORTRAIT")), Shown::Portrait);
        assert_eq!(read(json!("LANDSCAPE")), Shown::Landscape);
        for other in [
            "UIA_DEVICE_ORIENTATION_PORTRAIT_UPSIDEDOWN",
            "LANDSCAPERIGHT",
        ] {
            assert_eq!(read(json!(other)), Shown::Unknown, "{other}");
        }
        assert_eq!(shown_orientation(&Value::Null), Shown::Unknown);
    }

    /// A runner whose HTTP side is `replies` (status, body) served in turn on a local port;
    /// the paths it was asked are returned with it.
    async fn rotating_runner(
        replies: Vec<(u16, &'static str)>,
    ) -> (
        InputRunner,
        std::sync::Arc<std::sync::Mutex<Vec<String>>>,
        tokio::task::JoinHandle<()>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = seen.clone();
        let server = tokio::spawn(async move {
            for (status, body) in replies {
                let (mut socket, _) = listener.accept().await.unwrap();
                // The whole request is read first: closing on unread bytes resets the peer.
                let mut buf = Vec::new();
                loop {
                    let mut chunk = [0u8; 4096];
                    let n = socket.read(&mut chunk).await.unwrap();
                    buf.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&buf).to_string();
                    if let Some(end) = text.find("\r\n\r\n") {
                        let length = text
                            .lines()
                            .find_map(|l| l.strip_prefix("Content-Length: "))
                            .and_then(|v| v.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        if buf.len() >= end + 4 + length {
                            break;
                        }
                    }
                    assert!(n > 0, "the request ended early");
                }
                let head = String::from_utf8_lossy(&buf);
                let line = head.lines().next().unwrap_or("").to_string();
                log.lock().unwrap().push(line);
                let reply = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        let mut xcodebuild = Command::new("/bin/sh");
        xcodebuild.args(["-c", "sleep 300"]).stdin(Stdio::null());
        let mut iproxy = Command::new("/bin/sh");
        iproxy.args(["-c", "sleep 300"]).stdin(Stdio::null());
        let runner = InputRunner::from_trees(
            ProcessTree::spawn(xcodebuild, Duration::from_secs(1)).unwrap(),
            ProcessTree::spawn(iproxy, Duration::from_secs(1)).unwrap(),
        )
        .on_port(port);
        *runner.session.lock().unwrap() = "S1".into();
        (runner, seen, server)
    }

    const LANDSCAPE_OK: (u16, &str) = (200, r#"{"value":null}"#);

    #[cfg(unix)]
    #[tokio::test]
    async fn a_rotation_the_runner_accepts_reports_what_it_reads_back() {
        let (runner, seen, server) =
            rotating_runner(vec![LANDSCAPE_OK, (200, r#"{"value":"LANDSCAPE"}"#)]).await;
        let shown = runner
            .set_orientation(Orientation::Landscape)
            .await
            .unwrap();
        assert_eq!(shown, Shown::Landscape);
        server.await.unwrap();
        assert_eq!(
            *seen.lock().unwrap(),
            [
                "POST /session/S1/orientation HTTP/1.1",
                "GET /session/S1/orientation HTTP/1.1"
            ]
        );
        runner.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_app_that_does_not_follow_is_applied_and_read_back() {
        let (runner, _, server) = rotating_runner(vec![
            (
                500,
                r#"{"value":{"error":"unknown error","message":"Unable To Rotate Device"}}"#,
            ),
            (200, r#"{"value":"PORTRAIT"}"#),
        ])
        .await;
        let shown = runner
            .set_orientation(Orientation::Landscape)
            .await
            .unwrap();
        assert_eq!(shown, Shown::Portrait);
        server.await.unwrap();
        runner.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn any_other_refusal_of_a_rotation_is_an_error() {
        // The phrase only in another field is not the refusal.
        let (runner, _, server) = rotating_runner(vec![(
            500,
            r#"{"value":{"message":"boom","stacktrace":"Unable To Rotate Device"}}"#,
        )])
        .await;
        let error = runner
            .set_orientation(Orientation::Landscape)
            .await
            .unwrap_err();
        assert!(format!("{error:#}").contains("answered 500"), "{error:#}");
        server.await.unwrap();
        runner.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_read_back_after_a_rotation_is_unknown() {
        let (runner, _, server) =
            rotating_runner(vec![LANDSCAPE_OK, (500, r#"{"value":{"message":"no"}}"#)]).await;
        let shown = runner
            .set_orientation(Orientation::Landscape)
            .await
            .unwrap();
        assert_eq!(shown, Shown::Unknown);
        server.await.unwrap();
        runner.stop().await;
    }
    // The helper runs only on a Mac, and so does the `pkill` these lean on.
    /// A stand-in with the helper's command line: the shell's argv0, which `pkill -f` reads. A
    /// loop, since a shell given one command becomes it and loses that command line.
    #[cfg(target_os = "macos")]
    fn fake_helper(token: &str) -> std::process::Child {
        std::process::Command::new("/bin/sh")
            .args(["-c", "while :; do sleep 1; done"])
            .arg(format!(
                "xenon-ios-capture serve --device-name iPhone --connect 127.0.0.1:1 --token {token} --max-size 320"
            ))
            .spawn()
            .unwrap()
    }

    #[cfg(target_os = "macos")]
    fn exited_within(child: &mut std::process::Child, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        while Instant::now() < deadline {
            if child.try_wait().unwrap().is_some() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn dropping_a_capture_stops_its_own_helper_and_no_other() {
        let id = format!("{:x}", std::process::id());
        let (ours, other) = (format!("aa{id}"), format!("aa{id}b"));
        let mut helper = fake_helper(&ours);
        // A token ours is a prefix of: another launch's helper, which must be left alone.
        let mut bystander = fake_helper(&other);
        drop(HelperStop { token: ours });
        assert!(
            exited_within(&mut helper, Duration::from_secs(5)),
            "the helper launched with the token is stopped"
        );
        assert!(
            !exited_within(&mut bystander, Duration::from_millis(300)),
            "a helper with another token keeps running"
        );
        bystander.kill().unwrap();
        bystander.wait().unwrap();
    }

    #[test]
    fn a_phone_expected_to_re_enumerate_stays_listed_until_its_hold_ends() {
        let before = vec!["AAA".to_string(), "BBB".to_string()];
        let held = |udid: &str| udid == "BBB";
        assert_eq!(
            listed(vec!["AAA".to_string()], &before, held),
            before,
            "a held phone is not reported unplugged"
        );
        assert_eq!(
            listed(vec!["AAA".to_string()], &before, |_| false),
            vec!["AAA".to_string()],
            "once nothing holds it, a missing phone is dropped"
        );
        assert_eq!(
            listed(vec![], &[], |_| true),
            Vec::<String>::new(),
            "a hold never makes up a phone that was not listed"
        );
        assert_eq!(
            listed(vec!["BBB".to_string(), "AAA".to_string()], &before, held),
            before,
            "a phone seen again is listed once"
        );
    }

    use super::*;

    #[test]
    fn only_the_last_capture_of_a_phone_to_close_counts_as_last() {
        const PHONE: &str = "00008150-LAST-CAPTURE";
        let first = OpenCapture::new(PHONE);
        let second = OpenCapture::new(PHONE);
        assert_eq!(captures_open(PHONE), 2);
        assert!(!first.close(), "another capture still runs");
        assert!(second.close(), "the phone's last capture");
        assert_eq!(captures_open(PHONE), 0);
        std::mem::forget(first);
        std::mem::forget(second);
    }

    #[test]
    fn stops_the_app_in_front_but_never_the_home_screen_or_a_helper() {
        let info = |b: &str| json!({ "value": { "bundleId": b, "pid": 1 } });
        assert_eq!(
            stoppable_foreground(&info("com.example.apple-samplecode.Food-TruckJM7967FMBS")),
            Some("com.example.apple-samplecode.Food-TruckJM7967FMBS".to_string())
        );
        assert_eq!(
            stoppable_foreground(&info("com.apple.Preferences")),
            Some("com.apple.Preferences".to_string())
        );
        assert_eq!(stoppable_foreground(&info("com.apple.springboard")), None);
        assert_eq!(
            stoppable_foreground(&info("dev.xenon.InputAgent.xctrunner")),
            None
        );
        assert_eq!(
            stoppable_foreground(&info("com.facebook.WebDriverAgentRunner.xctrunner")),
            None
        );
        assert_eq!(stoppable_foreground(&info("a;rm -rf")), None);
        assert_eq!(stoppable_foreground(&json!({ "value": {} })), None);
    }

    #[test]
    fn lists_usb_udids_and_marks_untrusted_devices_not_ready() {
        let out = "00008150-000E78612168C01C\n\n  00008030-001A2B3C4D5E6F70  \nERROR: something\n00008150-000E78612168C01C\n";
        assert_eq!(
            parse_udids(out),
            vec![
                "00008030-001A2B3C4D5E6F70".to_string(),
                "00008150-000E78612168C01C".to_string()
            ]
        );
        let facts = Facts {
            name: Some("Lab 1".into()),
            os_version: "27.2".into(),
            product_type: Some("iPhone18,2".into()),
        };
        let trusted = to_reported("u1", Some(&facts));
        assert!(trusted.ready);
        assert_eq!(
            (trusted.platform, trusted.os_version.as_str()),
            (Platform::Ios, "27.2")
        );
        assert_eq!(trusted.name.as_deref(), Some("Lab 1"));
        let untrusted = to_reported("u2", None);
        assert!(!untrusted.ready);
        assert_eq!(untrusted.os_version, "");
    }

    #[test]
    fn reads_the_png_out_of_a_screenshot_reply() {
        use base64::Engine;
        let png = b"\x89PNG\r\n\x1a\nrest".to_vec();
        let body = json!({ "value": base64::engine::general_purpose::STANDARD.encode(&png) });
        assert_eq!(png_from_reply(200, &body.to_string()).unwrap(), png);
        // This fork's sessionless route: a JPEG under value.screenshot.
        let jpeg = json!({ "value": { "screenshot": "/9j/4AAQ" } });
        assert!(png_from_reply(200, &jpeg.to_string()).is_err());
        let gone = json!({ "value": { "error": "invalid session id", "message": "Session does not exist" } });
        let err = png_from_reply(404, &gone.to_string()).unwrap_err();
        assert!(err.to_string().contains("Session does not exist"), "{err}");
        let not_png =
            json!({ "value": base64::engine::general_purpose::STANDARD.encode(b"GIF89a") });
        assert!(png_from_reply(200, &not_png.to_string()).is_err());
    }

    #[test]
    fn places_stream_points_in_portrait_or_landscape_points() {
        // Points as the runner measured them at start, portrait or landscape.
        for points in [(440.0, 956.0), (956.0, 440.0)] {
            // Portrait stream: the fast routes' portrait points.
            let p = place((588, 1280), (294.0, 640.0), points);
            assert_eq!(
                p,
                Placement {
                    at: (220.0, 478.0),
                    landscape: false
                }
            );
            // Landscape stream: the app's own landscape points, for the session routes. The
            // Calculator key C at (856, 368) of a 1280x588 frame, tapped on the iPhone.
            let l = place((1280, 588), (856.0, 368.0), points);
            assert!(l.landscape);
            assert!(
                (l.at.0 - 639.3).abs() < 0.1 && (l.at.1 - 275.4).abs() < 0.1,
                "{l:?}"
            );
        }
        // Off the frame stays on the screen.
        let edge = place((588, 1280), (-5.0, 2000.0), (440.0, 956.0));
        assert_eq!(edge.at, (0.0, 955.0));
    }

    #[test]
    fn turns_touches_into_taps_holds_and_swipes() {
        let t0 = Instant::now();
        let ms = |n| t0 + Duration::from_millis(n);
        let mut g = GestureBuilder::default();
        assert_eq!(g.touch(TouchAction::Down, (100.0, 200.0), t0), None);
        assert_eq!(
            g.touch(TouchAction::Up, (103.0, 201.0), ms(120)),
            Some(Gesture::Tap { x: 100.0, y: 200.0 })
        );

        g.touch(TouchAction::Down, (50.0, 50.0), t0);
        assert_eq!(
            g.touch(TouchAction::Up, (52.0, 50.0), ms(900)),
            Some(Gesture::Hold {
                x: 50.0,
                y: 50.0,
                seconds: 0.9
            })
        );

        g.touch(TouchAction::Down, (200.0, 800.0), t0);
        g.touch(TouchAction::Move, (200.0, 500.0), ms(100));
        assert_eq!(
            g.touch(TouchAction::Up, (200.0, 300.0), ms(10)),
            Some(Gesture::Swipe {
                from: (200.0, 800.0),
                to: (200.0, 300.0),
                seconds: 0.05
            })
        );
        // A lift without a press is ignored.
        assert_eq!(g.touch(TouchAction::Up, (1.0, 1.0), ms(1)), None);
    }

    #[cfg(unix)]
    mod runner_lifetime {
        use super::super::*;
        use crate::process_tree::test_support::{alive, fake_appium, pids};
        use std::sync::Arc;

        /// Fake xcodebuild and iproxy trees, each with a helper, and all four pids.
        async fn fake_runner(dirs: &[tempfile::TempDir; 2]) -> (InputRunner, Vec<u32>) {
            let grace = Duration::from_secs(5);
            let xcodebuild = ProcessTree::spawn(fake_appium(dirs[0].path(), "plain"), grace);
            let iproxy = ProcessTree::spawn(fake_appium(dirs[1].path(), "plain"), grace);
            let (a, b) = pids(dirs[0].path()).await;
            let (c, d) = pids(dirs[1].path()).await;
            (
                InputRunner::from_trees(xcodebuild.unwrap(), iproxy.unwrap()),
                vec![a, b, c, d],
            )
        }

        fn temp_dirs() -> [tempfile::TempDir; 2] {
            [tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap()]
        }

        async fn all_gone_within(pids: &[u32], limit: Duration) -> bool {
            let deadline = Instant::now() + limit;
            while pids.iter().any(|p| alive(*p)) {
                if Instant::now() > deadline {
                    return false;
                }
                sleep(Duration::from_millis(20)).await;
            }
            true
        }

        #[tokio::test]
        async fn the_runner_stops_when_the_input_task_lets_go() {
            let dirs = temp_dirs();
            let (runner, pids) = fake_runner(&dirs).await;
            let (tx, mut rx) = watch::channel(None);
            let serving = tokio::spawn(serve_until_unused(tx, Arc::new(runner)));
            rx.changed().await.unwrap();
            assert!(rx.borrow().is_some());
            assert!(pids.iter().all(|p| alive(*p)));
            // What the input task does when its stream's event sender is dropped.
            drop(rx);
            timeout(Duration::from_secs(5), serving)
                .await
                .expect("the runner was not stopped")
                .unwrap();
            // stop() waited, so nothing is left once it returns.
            assert!(all_gone_within(&pids, Duration::from_millis(200)).await);
        }

        #[tokio::test]
        async fn a_runner_still_held_elsewhere_stops_when_that_handle_drops() {
            let dirs = temp_dirs();
            let (runner, pids) = fake_runner(&dirs).await;
            let runner = Arc::new(runner);
            // A cleanup pressing Home holds the runner while the stream ends.
            let cleanup = runner.clone();
            let (tx, rx) = watch::channel(None);
            drop(rx);
            serve_until_unused(tx, runner).await;
            assert!(pids.iter().all(|p| alive(*p)));
            drop(cleanup);
            assert!(all_gone_within(&pids, Duration::from_secs(5)).await);
        }

        /// A runner whose xcodebuild is `script`, writing to `log`, with a sleeping forward.
        fn scripted_runner(script: &str, log: &Path) -> InputRunner {
            let mut xcodebuild = Command::new("/bin/sh");
            xcodebuild
                .args(["-c", script, "fake-xcodebuild"])
                .arg(log)
                .stdin(Stdio::null());
            let mut iproxy = Command::new("/bin/sh");
            iproxy.args(["-c", "sleep 300"]).stdin(Stdio::null());
            InputRunner::from_trees(
                ProcessTree::spawn(xcodebuild, Duration::from_secs(1)).unwrap(),
                ProcessTree::spawn(iproxy, Duration::from_secs(1)).unwrap(),
            )
        }

        #[test]
        fn an_earlier_starts_xcodebuild_cannot_write_into_a_new_starts_log() {
            use std::io::Write;
            let dir = tempfile::tempdir().unwrap();
            let log = dir.path().join("runner.log");
            let mut earlier = new_runner_log(&log).unwrap();
            let _this = new_runner_log(&log).unwrap();
            writeln!(
                earlier,
                "{}",
                crate::wda::fakes::serving_line(INPUT_DEVICE_PORT)
            )
            .unwrap();
            assert_eq!(std::fs::read_to_string(&log).unwrap(), "");
        }

        #[tokio::test]
        async fn a_start_fails_at_once_when_xcodebuild_exits() {
            let dir = tempfile::tempdir().unwrap();
            let log = dir.path().join("runner.log");
            std::fs::write(&log, "").unwrap();
            // What xcodebuild does with an expired profile: it reports and exits.
            let mut runner = scripted_runner(
                "echo 'Provisioning profile has expired' >> \"$1\"; exit 65",
                &log,
            );
            let started = Instant::now();
            let err = runner
                .wait_ready(&log, Duration::from_secs(60))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("xcodebuild exited"), "{err}");
            assert!(started.elapsed() < Duration::from_secs(5));
            runner.stop().await;
        }

        #[tokio::test]
        async fn a_start_fails_at_once_when_the_phone_is_locked() {
            let dir = tempfile::tempdir().unwrap();
            let log = dir.path().join("runner.log");
            std::fs::write(&log, "").unwrap();
            // xcodebuild waits without end for an unlock.
            let mut runner = scripted_runner(
                "echo 'Unlock iPhone to Continue' >> \"$1\"; exec sleep 300",
                &log,
            );
            let started = Instant::now();
            let err = runner
                .wait_ready(&log, Duration::from_secs(60))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("locked"), "{err}");
            assert!(started.elapsed() < Duration::from_secs(5));
            runner.stop().await;
        }

        #[tokio::test]
        async fn another_runners_answer_does_not_make_a_refused_runner_ready() {
            let dir = tempfile::tempdir().unwrap();
            let log = dir.path().join("runner.log");
            std::fs::write(&log, "").unwrap();
            let script = format!(
                "sleep 1; echo '{}' >> \"$1\"; exit 65",
                crate::wda::fakes::UNTRUSTED
            );
            let mut runner = scripted_runner(&script, &log);
            runner.port = crate::wda::fakes::answering_runner().await;
            let err = runner
                .wait_ready(&log, Duration::from_secs(60))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("does not trust"), "{err}");
            runner.stop().await;
        }

        /// xcodebuild lives on for a while after the refusal; the reason is given without it.
        #[tokio::test]
        async fn a_passcode_nobody_entered_is_named_at_once() {
            let dir = tempfile::tempdir().unwrap();
            let log = dir.path().join("runner.log");
            std::fs::write(&log, "").unwrap();
            let script = format!(
                "echo '{}' >> \"$1\"; sleep 60",
                crate::wda::fakes::NO_AUTOMATION
            );
            let mut runner = scripted_runner(&script, &log);
            let started = Instant::now();
            let err = runner
                .wait_ready(&log, Duration::from_secs(60))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("passcode"), "{err}");
            assert!(started.elapsed() < Duration::from_secs(5));
            runner.stop().await;
        }

        #[tokio::test]
        async fn the_runner_is_ready_once_it_says_it_is_serving_its_port() {
            let dir = tempfile::tempdir().unwrap();
            let log = dir.path().join("runner.log");
            std::fs::write(&log, "").unwrap();
            let script = format!(
                "sleep 1; echo '{}' >> \"$1\"; exec sleep 300",
                crate::wda::fakes::serving_line(INPUT_DEVICE_PORT)
            );
            let mut runner = scripted_runner(&script, &log);
            runner.port = crate::wda::fakes::answering_runner().await;
            let started = Instant::now();
            let (points, session) = runner
                .wait_ready(&log, Duration::from_secs(60))
                .await
                .unwrap();
            assert!(started.elapsed() >= Duration::from_secs(1));
            assert_eq!((points, session.as_str()), ((390.0, 844.0), "s1"));
            runner.stop().await;
        }

        #[tokio::test]
        async fn a_runner_that_does_not_know_the_screen_size_yet_is_asked_again() {
            let dir = tempfile::tempdir().unwrap();
            let log = dir.path().join("runner.log");
            std::fs::write(&log, crate::wda::fakes::serving_line(INPUT_DEVICE_PORT)).unwrap();
            let mut runner = scripted_runner("exec sleep 300", &log);
            runner.port = crate::wda::fakes::runner_without_a_size(3).await;
            let (points, _) = runner
                .wait_ready(&log, Duration::from_secs(60))
                .await
                .unwrap();
            assert_eq!(points, (390.0, 844.0));
            runner.stop().await;
        }

        #[tokio::test]
        async fn a_screen_size_that_never_comes_fails_in_time_and_says_what_was_answered() {
            let dir = tempfile::tempdir().unwrap();
            let log = dir.path().join("runner.log");
            let mut runner = scripted_runner("exec sleep 300", &log);
            runner.port = crate::wda::fakes::runner_without_a_size(usize::MAX).await;
            let err = runner
                .screen_size("s1", Duration::from_millis(600))
                .await
                .unwrap_err()
                .to_string();
            assert!(err.contains("no screen size"), "{err}");
            assert!(err.contains(r#"200 {"height":0,"width":0}"#), "{err}");
            runner.stop().await;
        }

        #[tokio::test]
        async fn dropping_the_runner_ends_xcodebuild_iproxy_and_their_helpers() {
            // A start abandoned by its stream: no stop(), only a drop.
            let dirs = temp_dirs();
            let (runner, pids) = fake_runner(&dirs).await;
            drop(runner);
            assert!(all_gone_within(&pids, Duration::from_secs(5)).await);
        }
    }
}
