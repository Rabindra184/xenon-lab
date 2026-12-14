//! Appium sessions for the Hub's WebDriver endpoint. On automation.start the Node starts an Appium
//! server for the leased device on a free local port, then opens an outbound tunnel to the Hub and
//! answers each forwarded WebDriver request from that Appium server. Appium runs as a
//! [`ProcessTree`], so the helpers it starts end with it (XEN-056). An iOS session also gets a
//! WebDriverAgent the Node starts itself ([`Wda`], XEN-051), stopped after Appium.
//!
//! When the Hub names the session, the Node also keeps its evidence (XEN-123, docs/adr/0026): a
//! screenshot when a command fails, taken before the failing reply is sent, and the device's log
//! for the session's span, uploaded once the session's tree has stopped.

use crate::apps::{Apps, SessionApp};
use crate::artifacts::{UploadSpec, Uploads};
use crate::evidence::{
    failure_signature, wants_shot, AppiumLog, Capture, CrashSink, DeviceLogs, EvidenceRequest,
    FailureShots, LogCapture,
};
use crate::http;
use crate::net_tunnel::{self, NetSession, Network, NetworkRequest};
use crate::process_tree::ProcessTree;
use crate::tls::HubSocket;
use crate::wda::{appium_args_with_wda, Wda, WdaConfig};
use anyhow::{anyhow, bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::process::Command as Process;
use tokio::sync::{mpsc, watch};
use tokio::task::AbortHandle;
use tokio::time::sleep;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tracing::{info, warn, Instrument};
use xenon_proto::{Command, CommandResult, TunnelRequest, TunnelResponse};

/// A WebDriver command can take minutes (session creation installs helper apps).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(600);
/// How long Appium gets after SIGTERM to delete its sessions (removing its port forwards and
/// stopping its on-device servers) before what is left of its process group is killed.
const STOP_GRACE: Duration = Duration::from_secs(10);
/// How long a start may spend fetching its library build (docs/adr/0060): inside the 5 minutes
/// the Hub adds to a start that carries one, with room left for its answer.
const APP_FETCH_DEADLINE: Duration = Duration::from_secs(270);

/// One Appium session: the tunnel task and the Appium process tree it serves.
struct Running {
    device: String,
    task: AbortHandle,
    /// The context of the session's start span (docs/adr/0040): its end is traced under it.
    trace: Option<opentelemetry::Context>,
    appium: ProcessTree,
    /// The iOS session's WebDriverAgent.
    wda: Option<Wda>,
    /// The device's log, captured for the session, and where it goes when the session ends.
    logs: Option<(LogCapture, Arc<Uploads>)>,
    /// Appium's own log, when the test asked for it (`xenon:debugLog`): masked and uploaded once
    /// Appium has stopped.
    debug_log: Option<(AppiumLog, Arc<Uploads>)>,
    /// The session's private-network tunnel (ADR-0025), stopped last: it puts the phone back.
    net: Option<NetSession>,
    /// An iPhone's proxy port held for the session's capture, tunnel or both, and the tunnel's
    /// relay: let go after any Android tunnel, before the HAR is read.
    ios_route: Option<IosRoute>,
    /// Its network capture (ADR-0034), and the session it belongs to: the HAR is uploaded at the
    /// end.
    capture: Option<CaptureRun>,
    /// Its CPU and memory sampler (ADR-0035), stopped first so its last batch is sent.
    metrics: Option<crate::metrics::Sampler>,
    /// The library build Appium installs (docs/adr/0060), removed once Appium has stopped: a
    /// reset during the session may read it again.
    app: Option<SessionApp>,
}

/// The app a device's session runs, stopped when the session ends, so a later `noReset` session
/// starts it in front instead of finding it running behind the home screen.
enum AppToStop {
    /// Force-stopped through adb (adb, package).
    Android(String, String),
    /// Terminated through the session's WebDriverAgent: the bundle id the Hub named, else the app
    /// in front at the end.
    Ios(Option<String>),
}

static APPS_TO_STOP: std::sync::LazyLock<Mutex<HashMap<String, AppToStop>>> =
    std::sync::LazyLock::new(Default::default);

/// A session id as a file name.
fn safe(id: &str) -> String {
    id.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// A started session: Appium's port, and whether the capture CA went in (docs/adr/0034).
#[derive(Debug)]
struct Started {
    port: u16,
    ca: Option<xenon_proto::CaptureStartAnswer>,
}

/// Why an iPhone session asking for network capture is refused rather than started uncaptured.
const IOS_NOT_SET_UP: &str = "this iPhone is not set up for network capture";

/// Why an iPhone session asking for a private-network tunnel is refused: the phone's proxy must
/// carry private names and addresses to the Node.
pub const IOS_NOT_SET_UP_FOR_ROUTING: &str =
    "the iPhone is not set up for network routing (xenon-node ios-capture-setup)";

/// Why an iPhone tunnel without its proxy is refused: the proxy port is the tunnel's only way in.
const IOS_TUNNEL_NEEDS_PROXY: &str =
    "an iPhone's tunnel needs the proxy (proxy: false is not available on iOS)";

/// A session's capture, its session id, and where its HAR goes.
struct CaptureRun {
    capture: Arc<crate::capture::Capture>,
    session_id: String,
    uploads: Option<Arc<Uploads>>,
}

impl CaptureRun {
    /// The session has ended (an iPhone's route already let go): keep the HAR.
    async fn finish(self, udid: &str) {
        if let Some(uploads) = self.uploads {
            upload_har(&uploads, udid, &self.session_id, &self.capture).await;
        }
    }
}

/// An iPhone session's one hold on its proxy port (capture, tunnel or both) and its tunnel's
/// relay. Dropped on a failed start, the hold goes first (fields drop in order), then the relay.
struct IosRoute {
    phone: crate::ios_listener::PhoneHold,
    relay: Option<net_tunnel::TunnelRelay>,
}

impl IosRoute {
    /// The phone back to idle first, so nothing it opens meanwhile meets a closed tunnel; then
    /// the channel.
    async fn finish(self) {
        self.phone.finish().await;
        if let Some(relay) = self.relay {
            relay.stop().await;
        }
    }
}

/// The session's HAR as a `network_capture` artifact (ADR-0034); never fails the session's end.
async fn upload_har(
    uploads: &Uploads,
    udid: &str,
    session_id: &str,
    capture: &crate::capture::Capture,
) {
    let path = std::env::temp_dir().join(format!("xenon-capture-{}.har", safe(session_id)));
    let har = capture.har();
    let entries = har["log"]["entries"].as_array().map(Vec::len).unwrap_or(0);
    if let Err(e) = tokio::fs::write(&path, har.to_string()).await {
        warn!(error = %e, "could not write the network capture");
        return;
    }
    let spec = UploadSpec {
        request_id: format!("capture:{session_id}"),
        device_udid: udid.to_string(),
        session_id: Some(session_id.to_string()),
        kind: xenon_proto::ArtifactKind::NetworkCapture,
        content_type: "application/json".into(),
        name: Some("network.har".into()),
        path: path.clone(),
        media_started_at: None,
    };
    match uploads.upload(&spec).await {
        Ok(artifact) => info!(
            device = udid,
            session = session_id,
            entries,
            artifact,
            "network capture stored"
        ),
        Err(e) => warn!(device = udid, error = %e, "network capture not stored"),
    }
    let _ = tokio::fs::remove_file(&path).await;
}

/// Live sessions, and the Appium trees still being stopped (until their exit, a cleanup of that
/// device must wait for them).
#[derive(Default)]
struct Sessions {
    live: HashMap<String, Running>,
    /// Tunnel id, device, and a receiver that closes once that tree has gone.
    stopping: Vec<(String, String, watch::Receiver<()>)>,
    /// Tunnels whose session was stopped and that no `automation.stop` has answered for yet
    /// (the Hub closes the tunnel first, so its stop usually finds the tree already gone).
    /// Only the first stop for a tunnel ends the session's shaping: a duplicate or very late
    /// one must not end the next session's.
    unclaimed: VecDeque<String>,
    /// Starts not yet live, by tunnel id: a stop of their device (a cleanup, a disconnect) or of
    /// their tunnel cannot find them in `live`, so it marks them cancelled here instead, and the
    /// start gives up rather than going live after the stop.
    pending: HashMap<String, Pending>,
}

/// A start that is launching: its device, the cancel signal a stop sends it, and which start it
/// is (a later start may reuse a refused one's tunnel id).
struct Pending {
    device: String,
    cancel: watch::Sender<bool>,
    id: u64,
}

/// Why a start that launched did not go live; its own error code (lease_not_current) or the
/// generic one.
#[derive(Debug)]
enum NotAdmitted {
    /// A stop for its device or tunnel arrived while it launched.
    Stopped,
    /// Its lease ended (lease.end, a cleanup, a newer grant) while it waited or launched.
    LeaseEnded,
}

impl std::fmt::Display for NotAdmitted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            NotAdmitted::Stopped => "the device's sessions were stopped while this one started",
            NotAdmitted::LeaseEnded => "the lease ended while the session started",
        })
    }
}

impl std::error::Error for NotAdmitted {}

/// What a start that was not admitted still owns and must stop.
struct Unserved {
    error: anyhow::Error,
    appium: ProcessTree,
    wda: Option<Wda>,
    logs: Option<(LogCapture, Arc<Uploads>)>,
    debug_log: Option<(AppiumLog, Arc<Uploads>)>,
    net: Option<NetSession>,
    ios_route: Option<IosRoute>,
    app: Option<SessionApp>,
}

static START_IDS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Enough for every session a Node runs at once, several times over.
const UNCLAIMED_KEPT: usize = 256;

impl Sessions {
    /// True once for each stopped tunnel: the first stop to ask for it.
    fn claim(&mut self, tunnel: &str) -> bool {
        match self.unclaimed.iter().position(|t| t == tunnel) {
            Some(i) => {
                self.unclaimed.remove(i);
                true
            }
            None => false,
        }
    }

    /// Admit a launched start into `live`: only while it is still pending, not cancelled, and
    /// its lease is current. Called with the lock held up to the insert, so no stop or lease end
    /// can fall between the check and the insert.
    fn admit(
        &mut self,
        tunnel: &str,
        id: u64,
        lease_current: impl FnOnce() -> bool,
    ) -> Result<(), NotAdmitted> {
        match self.pending.get(tunnel) {
            Some(p) if p.id == id && !*p.cancel.borrow() => {}
            _ => return Err(NotAdmitted::Stopped),
        }
        if !lease_current() {
            return Err(NotAdmitted::LeaseEnded);
        }
        self.pending.remove(tunnel);
        Ok(())
    }

    /// Start stopping every live session `pick` (tunnel id, device) selects, and return how many
    /// trees it selects, live or already stopping, with a future that waits for all of them.
    /// Starts it selects that are still launching are told to give up; they are not waited for
    /// (a start may wait on the device lock its stopper holds) and stop their own Appium.
    fn stop_where(
        &mut self,
        pick: impl Fn(&str, &str) -> bool,
    ) -> (usize, impl std::future::Future<Output = ()>) {
        for (tunnel, pending) in &self.pending {
            if pick(tunnel, &pending.device) {
                pending.cancel.send_replace(true);
            }
        }
        self.stopping
            .retain(|(_, _, done)| done.has_changed().is_ok());
        let tunnels: Vec<String> = self
            .live
            .iter()
            .filter(|(tunnel, r)| pick(tunnel, &r.device))
            .map(|(tunnel, _)| tunnel.clone())
            .collect();
        for tunnel in tunnels {
            let Some(running) = self.live.remove(&tunnel) else {
                continue;
            };
            let (finished, done) = watch::channel(());
            let device = running.device.clone();
            let span = crate::telemetry::session_stop(running.trace.clone(), &device);
            // On its own task, so it completes even when whoever asked stops waiting.
            tokio::spawn(
                async move {
                    running.task.abort();
                    let app = APPS_TO_STOP.lock().unwrap().remove(&device);
                    // An iPhone's app is stopped while Appium still holds its WebDriverAgent session.
                    if let Some(AppToStop::Ios(bundle)) = &app {
                        let port = running.wda.as_ref().map(|w| w.port).or_else(|| {
                            crate::simulator::session_ports(&device).map(|(wda, _)| wda)
                        });
                        if port.is_none() {
                            tracing::debug!(
                                device,
                                "no WebDriverAgent to stop the session's app with"
                            );
                        }
                        if let Some(port) = port {
                            let stopped = tokio::time::timeout(
                                Duration::from_secs(15),
                                crate::ios::stop_session_app(port, bundle.as_deref()),
                            )
                            .await;
                            match stopped {
                                Ok(Ok(Some(app))) => {
                                    info!(device, app, "stopped the session's app")
                                }
                                Ok(Ok(None)) => {
                                    tracing::debug!(device, "no app of the session in front")
                                }
                                Ok(Err(e)) => {
                                    warn!(device, error = %e, "could not stop the session's app")
                                }
                                Err(_) => warn!(device, "stopping the session's app timed out"),
                            }
                        }
                    }
                    crate::simulator::clear_session_ports(&device);
                    if let Some(metrics) = running.metrics {
                        metrics.stop().await;
                    }
                    // Appium first: during its grace period it can still delete its WDA session.
                    running.appium.stop().await;
                    // Nothing reads the session's build once Appium has gone.
                    drop(running.app);
                    // Appium has written its last line: keep its log, if the test asked for it.
                    if let Some((debug_log, uploads)) = running.debug_log {
                        debug_log.finish(uploads).await;
                    }
                    // Then the session's app, so a later `noReset` session starts it in front
                    // instead of finding it running behind the home screen.
                    if let Some(AppToStop::Android(adb, pkg)) = app {
                        let stopped = tokio::time::timeout(
                            Duration::from_secs(10),
                            Process::new(&adb)
                                .args(["-s", &device, "shell", "am", "force-stop", &pkg])
                                .stdin(Stdio::null())
                                .stdout(Stdio::null())
                                .stderr(Stdio::null())
                                .kill_on_drop(true)
                                .status(),
                        )
                        .await;
                        if !matches!(stopped, Ok(Ok(s)) if s.success()) {
                            warn!(device, app = pkg, "could not stop the session's app");
                        }
                    }
                    if let Some(wda) = running.wda {
                        wda.stop().await;
                    }
                    // Before a cleanup may act, so the log never shows the device being wiped; the
                    // upload itself runs on a task of its own.
                    if let Some((logs, uploads)) = running.logs {
                        logs.finish(uploads).await;
                    }
                    if let Some(net) = running.net {
                        net.stop().await;
                    }
                    if let Some(route) = running.ios_route {
                        route.finish().await;
                    }
                    if let Some(capture) = running.capture {
                        capture.finish(&device).await;
                    }
                    drop(finished);
                }
                .instrument(span),
            );
            self.unclaimed.push_back(tunnel.clone());
            if self.unclaimed.len() > UNCLAIMED_KEPT {
                self.unclaimed.pop_front();
            }
            self.stopping.push((tunnel, running.device, done));
        }
        let mut waiting: Vec<watch::Receiver<()>> = self
            .stopping
            .iter()
            .filter(|(tunnel, device, _)| pick(tunnel, device))
            .map(|(_, _, done)| done.clone())
            .collect();
        let count = waiting.len();
        (count, async move {
            for done in &mut waiting {
                // Err once the sender is dropped, which is when the tree has gone.
                while done.changed().await.is_ok() {}
            }
        })
    }
}

pub struct Automation {
    appium: String,
    appium_args: Vec<String>,
    /// How to start WebDriverAgent for iOS sessions; None refuses them.
    wda: Option<WdaConfig>,
    /// e.g. ws://hub:4723/ws/nodes/tunnel/
    tunnel_base: String,
    /// e.g. ws://hub:4723/ws/nodes/net/
    net_base: String,
    /// Android phone network changes for tunnels; None on a Node without adb.
    network: Option<Arc<Network>>,
    tls: crate::tls::HubTls,
    identity: Mutex<Option<(String, String)>>,
    running: Mutex<Sessions>,
    /// Sessions asked for and not yet running, per device.
    starting: Starting,
    /// Where failure screenshots and device logs go; None collects nothing.
    evidence: Option<EvidenceConfig>,
    /// This Node's capture CA and upstream TLS (ADR-0034); None refuses capturing sessions.
    capture: Option<(Arc<crate::capture::CaptureCa>, Arc<rustls::ClientConfig>)>,
    /// The Node's lease book; None (tests) checks no lease.
    book: Option<Arc<Mutex<crate::leases::LeaseBook>>>,
    /// iPhones' per-phone proxies and their setup record; None refuses capturing iOS sessions.
    ios_capture: Option<(
        Arc<crate::ios_listener::PhoneProxies>,
        Arc<Mutex<crate::ios_proxy::Registry>>,
    )>,
}

/// A start's place in `Sessions::pending`, given up when the start returns.
struct StartTicket {
    automation: Arc<Automation>,
    tunnel: String,
    id: u64,
    /// The start's lease token, checked again when it is admitted.
    token: u64,
    cancelled: watch::Receiver<bool>,
}

impl StartTicket {
    /// Resolves once a stop has cancelled this start; never otherwise.
    async fn cancelled(&self) {
        let mut cancelled = self.cancelled.clone();
        if cancelled.wait_for(|c| *c).await.is_err() {
            std::future::pending::<()>().await
        }
    }
}

impl Drop for StartTicket {
    fn drop(&mut self) {
        let mut sessions = self.automation.running.lock().unwrap();
        if sessions
            .pending
            .get(&self.tunnel)
            .is_some_and(|p| p.id == self.id)
        {
            sessions.pending.remove(&self.tunnel);
        }
    }
}

/// Appium sessions asked for and not yet answered, per device.
#[derive(Clone, Default)]
pub struct Starting(Arc<Mutex<HashMap<String, usize>>>);

/// One session being started; it stops counting when dropped.
pub struct StartingGuard {
    starting: Starting,
    udid: String,
}

impl Starting {
    pub fn mark(&self, udid: &str) -> StartingGuard {
        *self.0.lock().unwrap().entry(udid.to_string()).or_default() += 1;
        StartingGuard {
            starting: self.clone(),
            udid: udid.to_string(),
        }
    }

    pub fn on(&self, udid: &str) -> bool {
        self.0.lock().unwrap().get(udid).is_some_and(|n| *n > 0)
    }
}

impl Drop for StartingGuard {
    fn drop(&mut self) {
        let mut all = self.starting.0.lock().unwrap();
        if let Some(n) = all.get_mut(&self.udid) {
            *n -= 1;
            if *n == 0 {
                all.remove(&self.udid);
            }
        }
    }
}

/// What the Node needs to keep a session's evidence (docs/adr/0026).
#[derive(Clone)]
pub struct EvidenceConfig {
    pub adb: String,
    pub uploads: Arc<Uploads>,
    pub logs: DeviceLogs,
}

/// The tunnel channel prefix on the same Hub as the Node endpoint.
pub fn tunnel_base(hub_url: &str) -> String {
    crate::stream::media_base(hub_url).replace(
        xenon_proto::NODE_MEDIA_WS_PREFIX,
        xenon_proto::NODE_TUNNEL_WS_PREFIX,
    )
}

/// The network channel prefix on the same Hub as the Node endpoint (ADR-0025).
pub fn net_base(hub_url: &str) -> String {
    crate::stream::media_base(hub_url).replace(
        xenon_proto::NODE_MEDIA_WS_PREFIX,
        xenon_proto::NODE_NET_WS_PREFIX,
    )
}

/// How long XCUITest may take to build and start WebDriverAgent on a simulator: the first build
/// of a simulator takes minutes.
const SIM_WDA_TIMEOUT_MS: u64 = 600_000;

/// Where XCUITest keeps a simulator's WebDriverAgent build, one folder per simulator so builds
/// are reused and two simulators never share one (as the Xenon plugin does).
fn sim_derived_data(udid: &str) -> String {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    format!("{home}/Library/Developer/Xcode/DerivedData/XenonWDA-{udid}")
}

/// Only WebDriver paths are forwarded to Appium; nothing else on it is reachable through the Hub.
pub fn allowed_path(path: &str) -> bool {
    (path == "/session" || path.starts_with("/session/") || path == "/status")
        && !path.contains("..")
}

impl Automation {
    pub fn new(
        appium: String,
        appium_args: Vec<String>,
        wda: Option<WdaConfig>,
        hub_url: &str,
        tls: crate::tls::HubTls,
    ) -> Self {
        Automation {
            appium,
            appium_args,
            wda,
            tunnel_base: tunnel_base(hub_url),
            net_base: net_base(hub_url),
            network: None,
            tls,
            identity: Mutex::new(None),
            running: Mutex::new(Sessions::default()),
            starting: Starting::default(),
            evidence: None,
            capture: None,
            book: None,
            ios_capture: None,
        }
    }

    /// Capture iPhones through their per-phone proxies (`ios_listener`).
    pub fn with_ios_capture(
        mut self,
        proxies: Arc<crate::ios_listener::PhoneProxies>,
        registry: Arc<Mutex<crate::ios_proxy::Registry>>,
    ) -> Self {
        self.ios_capture = Some((proxies, registry));
        self
    }

    /// The phone's proxies, when `udid` is a real iPhone set up against this Node's capture CA.
    fn ios_proxies_for(
        &self,
        udid: &str,
        ca: &crate::capture::CaptureCa,
    ) -> Option<Arc<crate::ios_listener::PhoneProxies>> {
        if crate::simulator::is_simulator(udid) {
            return None;
        }
        let (proxies, registry) = self.ios_capture.as_ref()?;
        let set_up = registry
            .lock()
            .unwrap()
            .is_set_up(udid, &crate::ios_proxy::ca_sha256(ca));
        set_up.then(|| proxies.clone())
    }

    /// The phone's proxies, when `udid` is set up for capture and its PAC sends private names
    /// and addresses through them: a tunnel's staging hosts reach the Node only then.
    fn ios_routing_for(&self, udid: &str) -> Option<Arc<crate::ios_listener::PhoneProxies>> {
        let (ca, _) = self.capture.as_ref()?;
        self.ios_proxies_for(udid, ca)
            .filter(|proxies| proxies.routes_private())
    }

    /// Capture the traffic of sessions that ask for it (ADR-0034).
    pub fn with_capture(
        mut self,
        ca: Arc<crate::capture::CaptureCa>,
        client: Arc<rustls::ClientConfig>,
    ) -> Self {
        self.capture = Some((ca, client));
        self
    }

    /// The running capture of the session on `udid`, for `network.capture`.
    pub fn capture_of(&self, udid: &str) -> Option<Arc<crate::capture::Capture>> {
        let sessions = self.running.lock().unwrap();
        sessions
            .live
            .values()
            .find(|r| r.device == udid)
            .and_then(|r| r.capture.as_ref().map(|run| run.capture.clone()))
    }

    /// Keep failure screenshots and device logs of the sessions the Hub names.
    pub fn with_evidence(mut self, evidence: EvidenceConfig) -> Self {
        self.evidence = Some(evidence);
        self
    }

    /// The WebDriverAgent of the Appium session running on `udid`, if there is one.
    pub fn wda_port(&self, udid: &str) -> Option<u16> {
        let sessions = self.running.lock().unwrap();
        sessions
            .live
            .values()
            .find(|r| r.device == udid)
            .and_then(|r| r.wda.as_ref().map(|w| w.port))
            // A simulator session's WebDriverAgent is XCUITest's, on the port the Node chose.
            .or_else(|| crate::simulator::session_ports(udid).map(|(wda, _)| wda))
    }

    /// Serve private-network tunnels on Android phones (ADR-0025).
    pub fn with_network(mut self, network: Arc<Network>) -> Self {
        self.network = Some(network);
        self
    }

    /// The Node's lease book: a start becomes live only under the lease it was sent for.
    pub fn with_book(mut self, book: Arc<Mutex<crate::leases::LeaseBook>>) -> Self {
        self.book = Some(book);
        self
    }

    /// Whether `token` is still the device's current lease (always, without a book).
    fn lease_current(&self, udid: &str, token: u64) -> bool {
        self.book
            .as_ref()
            .is_none_or(|book| book.lock().unwrap().allows_input(udid, token))
    }

    /// Hold `tunnel` for a start on `udid`; None when a session or start already has it.
    fn reserve(self: &Arc<Self>, tunnel: &str, udid: &str, token: u64) -> Option<StartTicket> {
        let mut sessions = self.running.lock().unwrap();
        if sessions.live.contains_key(tunnel) || sessions.pending.contains_key(tunnel) {
            return None;
        }
        let id = START_IDS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (cancel, cancelled) = watch::channel(false);
        sessions.pending.insert(
            tunnel.to_string(),
            Pending {
                device: udid.to_string(),
                cancel,
                id,
            },
        );
        Some(StartTicket {
            automation: self.clone(),
            tunnel: tunnel.to_string(),
            id,
            token,
            cancelled,
        })
    }

    pub fn set_identity(&self, node_id: &str, credential: &str) {
        *self.identity.lock().unwrap() = Some((node_id.to_string(), credential.to_string()));
    }

    /// Stop every Appium session and wait until their process trees have gone.
    pub async fn close_all(&self) {
        let (_, gone) = self.running.lock().unwrap().stop_where(|_, _| true);
        gone.await;
    }

    /// The sessions being started, which a caller marks from the moment `automation.start`
    /// arrives until it has been answered.
    pub fn starting(&self) -> &Starting {
        &self.starting
    }

    /// Whether an Appium session is running on the device or being started on it: what a
    /// change that restarts the device's apps must not run under.
    pub fn runs_or_starts_on(&self, udid: &str) -> bool {
        self.starting.on(udid) || self.runs_on(udid)
    }

    /// Whether an Appium session is running on the device.
    pub fn runs_on(&self, udid: &str) -> bool {
        self.running
            .lock()
            .unwrap()
            .live
            .values()
            .any(|r| r.device == udid)
    }

    /// Stop every Appium session on one device and wait until Appium and every helper it started
    /// (chromedriver, the adb clients of the UiAutomator2 server, xcodebuild) have exited, so a
    /// cleanup that follows does not race them, including a tree whose tunnel the Hub has just
    /// closed. Returns how many Appium trees there were.
    pub async fn stop_device(&self, udid: &str) -> usize {
        let (count, gone) = self
            .running
            .lock()
            .unwrap()
            .stop_where(|_, device| device == udid);
        gone.await;
        count
    }

    pub async fn start(self: Arc<Self>, command: &Command) -> CommandResult {
        self.start_with(command, None, None).await
    }

    /// `automation.start`, applying its `network_profile` through `profiles` before Appium
    /// starts (ADR-0049), so the app under test never runs unshaped at the start of a session,
    /// and fetching the library build its `app` names through `apps` (docs/adr/0060), so Appium
    /// installs it from a local file.
    pub async fn start_with(
        self: Arc<Self>,
        command: &Command,
        profiles: Option<Arc<crate::network_profile::NetworkProfiles>>,
        apps: Option<Arc<Apps>>,
    ) -> CommandResult {
        let id = &command.command_id;
        let Some(tunnel_id) = command
            .params
            .get("tunnel_id")
            .and_then(Value::as_str)
            .map(String::from)
        else {
            return CommandResult::error(id, "invalid_params", "tunnel_id is required");
        };
        let ios = command
            .params
            .get("platform")
            .and_then(Value::as_str)
            .is_some_and(|p| p.eq_ignore_ascii_case("ios"));
        // An iPhone's tunnel is its own proxy port (the Hub refuses these first): the phone
        // sends localhost straight to itself, and has no other way into the tunnel. Checked
        // before parsing, which would call `proxy: false` with no ports a request for nothing.
        let network = command.params.get("network");
        let has_ports = network
            .and_then(|n| n.get("ports"))
            .and_then(Value::as_array)
            .is_some_and(|p| !p.is_empty());
        let proxy_off = network
            .and_then(|n| n.get("proxy"))
            .and_then(Value::as_bool)
            == Some(false);
        if ios && has_ports {
            return CommandResult::error(
                id,
                "invalid_params",
                "network ports are not available on iOS, only its proxy: the phone sends localhost directly (ADR-0025)",
            );
        }
        if ios && proxy_off {
            return CommandResult::error(id, "invalid_params", IOS_TUNNEL_NEEDS_PROXY);
        }
        let net = match net_tunnel::parse_request(&command.params) {
            Ok(net) => net,
            Err(e) => return CommandResult::error(id, "invalid_params", format!("{e:#}")),
        };
        let capture = match crate::capture::parse_config(&command.params) {
            Ok(c) => c,
            Err(e) => return CommandResult::error(id, "invalid_params", format!("{e:#}")),
        };
        let session_id = command
            .params
            .get("session_id")
            .and_then(Value::as_str)
            .unwrap_or(&tunnel_id)
            .to_string();
        let metrics = match crate::metrics::parse_request(&command.params) {
            Ok(m) => m.map(|m| (m, session_id.clone())),
            Err(e) => return CommandResult::error(id, "invalid_params", format!("{e:#}")),
        };
        let evidence = EvidenceRequest::from_params(&command.params);
        // Checked again here: the lease may have ended while this start waited for the device
        // to settle (hub.rs `start_after_grant`).
        if !self.lease_current(&command.device_udid, command.fencing_token()) {
            return CommandResult::error(id, "lease_not_current", "the lease has ended");
        }
        // Before anything is noted for the device: a duplicate must not touch the first
        // session's app or shaping, and two Appium trees must never share one `live` entry.
        let Some(ticket) = self.reserve(&tunnel_id, &command.device_udid, command.fencing_token())
        else {
            return CommandResult::error(
                id,
                "invalid_params",
                format!("tunnel {tunnel_id} already has a session on this Node"),
            );
        };
        // Joined to the Hub's span for the session's create when it sent one (docs/adr/0040).
        let span = crate::telemetry::automation_start(
            crate::telemetry::context_of_value(command.params.get("trace")),
            &session_id,
            &command.device_udid,
            if ios { "ios" } else { "android" },
        );
        // Inside the reserved start, so a stop or a cleanup cancels the download, and before
        // anything is noted for the device, so a failed fetch leaves nothing behind. Nothing
        // starts Appium after a failed fetch.
        let wants_app = command.params.get("app").is_some_and(|a| !a.is_null());
        let app = match apps.filter(|_| wants_app) {
            None if wants_app => {
                crate::telemetry::set_error(&span, "unsupported");
                return CommandResult::error(
                    id,
                    "unsupported",
                    "this Node cannot fetch a library app for a session",
                );
            }
            None => None,
            Some(apps) => {
                let platform = if ios {
                    xenon_proto::Platform::Ios
                } else {
                    xenon_proto::Platform::Android
                };
                let fetched = tokio::select! {
                    fetched = apps.fetch_for_session(command, platform, APP_FETCH_DEADLINE) => fetched,
                    () = ticket.cancelled() => {
                        crate::telemetry::set_error(&span, "automation_failed");
                        return CommandResult::error(
                            id,
                            "automation_failed",
                            NotAdmitted::Stopped.to_string(),
                        );
                    }
                };
                match fetched {
                    Ok(app) => app,
                    // The Node's failure, not the device's; the message names no path or URL.
                    Err(f) => {
                        warn!(
                            device = command.device_udid,
                            code = f.code,
                            error = f.message,
                            "the session's library app was not fetched"
                        );
                        crate::telemetry::set_error(&span, f.code);
                        return CommandResult::error(id, f.code, f.message);
                    }
                }
            }
        };
        // The fetch can take minutes: the lease may have ended meanwhile.
        if app.is_some() && !self.lease_current(&command.device_udid, command.fencing_token()) {
            crate::telemetry::set_error(&span, "lease_not_current");
            return CommandResult::error(id, "lease_not_current", "the lease has ended");
        }
        let app_path = app
            .as_ref()
            .map(|a| a.path().to_string_lossy().into_owned());
        // The app the session runs, stopped when it ends: only a plain package name or bundle id.
        let app_package = command.params.get("app_package").and_then(Value::as_str);
        // What on-phone shaping needs to know (ADR-0049): the app to put inside the VPN, and
        // whether its traffic goes through a proxy on 127.0.0.1, which the VPN cannot see.
        if !ios {
            crate::vpn_shaping::note_session(
                &command.device_udid,
                app_package.filter(|p| crate::metrics::valid_package(p)),
                net.is_some() || capture.is_some(),
            );
        }
        {
            let mut apps = APPS_TO_STOP.lock().unwrap();
            let udid = command.device_udid.clone();
            if ios {
                let bundle = app_package
                    .filter(|b| crate::apps::valid_package_id(xenon_proto::Platform::Ios, b));
                apps.insert(udid, AppToStop::Ios(bundle.map(str::to_string)));
            } else {
                match app_package.filter(|p| crate::metrics::valid_package(p)) {
                    Some(pkg) => {
                        let adb = self.evidence.as_ref().map(|e| e.adb.clone());
                        apps.insert(
                            udid,
                            AppToStop::Android(adb.unwrap_or_else(|| "adb".into()), pkg.into()),
                        );
                    }
                    None => {
                        apps.remove(&udid);
                    }
                }
            }
        }
        // After the session's app is noted, before Appium launches it: shaped from its first
        // connection. A refusal starts nothing; a not-applied answer starts it as device.network
        // would have, and the Hub reads why.
        let profile = command
            .params
            .get("network_profile")
            .and_then(Value::as_str)
            .filter(|_| !ios);
        let mut network = None;
        let profiles = profiles.filter(|_| profile.is_some());
        if let (Some(profile), Some(profiles)) = (profile, &profiles) {
            let loss = command.params.get("network_loss_ppm");
            let applied = profiles.at_start(command, profile, loss).await;
            match (applied.error, applied.result) {
                (None, result) => network = Some(result.unwrap_or_default()),
                (Some(e), _) => {
                    warn!(
                        device = command.device_udid,
                        code = e.code,
                        "network profile refused before Appium"
                    );
                    crate::telemetry::set_error(&span, "network_profile_failed");
                    return CommandResult::error(
                        id,
                        "network_profile_failed",
                        format!("{}: {}", e.code, e.message),
                    );
                }
            }
        }
        match self
            .clone()
            .run(
                &command.device_udid,
                &ticket,
                ios,
                net,
                evidence,
                capture.map(|c| (c, session_id)),
                metrics,
                app,
            )
            .instrument(span.clone())
            .await
        {
            Ok(Started { port, ca }) => {
                let answer = xenon_proto::AutomationStartResult {
                    tunnel_id,
                    appium_port: port,
                    network,
                    capture: ca,
                    // The one place the Node's path is answered: the Hub hands it to Appium only.
                    app: app_path.map(|path| xenon_proto::StartAppAnswer { path }),
                };
                CommandResult::ok(id, object(serde_json::to_value(answer).unwrap_or_default()))
            }
            Err(e) => {
                warn!(device = command.device_udid, error = %e, "could not start Appium");
                // No automation.stop follows a failed start: its profile goes now.
                if let (Some(profiles), Some(_)) = (&profiles, &network) {
                    profiles.take_back(&command.device_udid).await;
                }
                let code = match e.downcast_ref::<NotAdmitted>() {
                    Some(NotAdmitted::LeaseEnded) => "lease_not_current",
                    _ => "automation_failed",
                };
                // Not the reason itself: it can carry paths and Appium's own words.
                crate::telemetry::set_error(&span, code);
                CommandResult::error(id, code, format!("{e:#}"))
            }
        }
    }

    /// `automation.stop`. Always ok; the flag is true only for the first stop of a session this
    /// Node ran, while no other session is live on the device, so the caller may end what
    /// belongs to the device's session (its shaping VPN) without touching a newer one's.
    pub async fn stop(&self, command: &Command) -> (CommandResult, bool) {
        let tunnel_id = command
            .params
            .get("tunnel_id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let (count, gone, ended) = {
            let mut sessions = self.running.lock().unwrap();
            let (count, gone) = sessions.stop_where(|tunnel, _| tunnel == tunnel_id);
            let ended = sessions.claim(tunnel_id)
                && !sessions
                    .live
                    .values()
                    .any(|r| r.device == command.device_udid);
            (count, gone, ended)
        };
        gone.await;
        if count > 0 {
            info!(
                device = command.device_udid,
                "Appium session stopped by Hub"
            );
        }
        (CommandResult::ok(&command.command_id, Map::new()), ended)
    }

    #[allow(clippy::too_many_arguments)]
    async fn run(
        self: Arc<Self>,
        udid: &str,
        ticket: &StartTicket,
        ios: bool,
        net: Option<NetworkRequest>,
        evidence: Option<EvidenceRequest>,
        capture: Option<(crate::capture::CaptureConfig, String)>,
        metrics: Option<(crate::metrics::MetricsRequest, String)>,
        app: Option<SessionApp>,
    ) -> Result<Started> {
        let collect = self.evidence.clone().zip(evidence);
        let capturing = capture.is_some() && !ios;
        // From before Appium starts, so a session that fails to start still has its log.
        let mut logs = match &collect {
            Some((config, request)) if request.device_logs => {
                // Crashes are read from the device log, so they need it on (ADR-0058).
                let crashes = request
                    .crashes
                    .then(|| CrashSink::new(&request.session_id, config.uploads.clone()));
                match config
                    .logs
                    .start(ios, udid, &request.session_id, crashes)
                    .await
                {
                    Ok(capture) => Some((capture, config.uploads.clone())),
                    Err(e) => {
                        warn!(device = udid, error = %e, "device log not captured");
                        None
                    }
                }
            }
            _ => None,
        };
        let started = self
            .clone()
            .launch(
                udid, ticket, ios, net, collect, &mut logs, capture, metrics, app,
            )
            .await;
        // Still here only when the start failed: upload what the log caught.
        if let Some((logs, uploads)) = logs.take() {
            // Traced on its own, so the start's span ends with the start (docs/adr/0040).
            logs.finish(uploads)
                .instrument(crate::telemetry::after_failed_start())
                .await;
        }
        // A start that failed before its network session existed may have mounted the capture
        // CA (docs/adr/0034): nothing else would take it down until the next start.
        if started.is_err() && capturing {
            if let Some(network) = &self.network {
                if let Err(e) = network.restore_device(udid).await {
                    warn!(device = udid, error = %e, "could not put the phone back after a failed start");
                }
            }
        }
        started
    }

    /// Start Appium (and WebDriverAgent, and the network tunnel) and serve the session; on
    /// success the log capture moves into the session's entry.
    #[allow(clippy::too_many_arguments)]
    async fn launch(
        self: Arc<Self>,
        udid: &str,
        ticket: &StartTicket,
        ios: bool,
        mut net: Option<NetworkRequest>,
        collect: Option<(EvidenceConfig, EvidenceRequest)>,
        logs: &mut Option<(LogCapture, Arc<Uploads>)>,
        capture: Option<(crate::capture::CaptureConfig, String)>,
        metrics: Option<(crate::metrics::MetricsRequest, String)>,
        // Dropped, with its files, on every way the start fails: after Appium has stopped.
        app: Option<SessionApp>,
    ) -> Result<Started> {
        let tunnel_id = ticket.tunnel.as_str();
        let (node_id, credential) = self
            .identity
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| anyhow!("not connected to the Hub"))?;
        // An iPhone's tunnel goes through its own proxy port, never adb: from here on `net` is an
        // Android phone's only.
        let ios_net = if ios { net.take() } else { None };
        if net.is_some() && self.network.is_none() {
            bail!("this Node serves no network tunnels");
        }
        let hub_reads_user_ca = capture.as_ref().is_some_and(|(config, _)| config.user_ca);
        // An iPhone's proxies, when its capture or tunnel holds its port.
        let mut ios_proxies = None;
        // Made before Appium starts: a session that cannot be captured never starts uncaptured.
        let capture = match capture {
            None => None,
            Some((config, session_id)) => {
                let (ca, client) = self
                    .capture
                    .clone()
                    .ok_or_else(|| anyhow!("this Node does not capture network traffic"))?;
                // An iPhone's Wi-Fi proxy already points at its own port here; an Android phone
                // is pointed at the session's listener through adb.
                if ios {
                    ios_proxies = Some(
                        self.ios_proxies_for(udid, &ca)
                            .ok_or_else(|| anyhow!(IOS_NOT_SET_UP))?,
                    );
                } else if self.network.is_none() {
                    bail!("this Node cannot point a phone at its capture proxy");
                }
                let capture = crate::capture::Capture::new(&session_id, config, ca, client)?;
                let uploads = self.evidence.as_ref().map(|e| e.uploads.clone());
                Some(CaptureRun {
                    capture,
                    session_id,
                    uploads,
                })
            }
        };
        // Checked before the channel opens: nothing is started for a phone that cannot route.
        let ios_net = match ios_net {
            None => None,
            Some(request) => {
                ios_proxies = Some(
                    self.ios_routing_for(udid)
                        .ok_or_else(|| anyhow!(IOS_NOT_SET_UP_FOR_ROUTING))?,
                );
                Some(request)
            }
        };
        let relay = match ios_net {
            None => None,
            Some(request) => {
                let socket = self
                    .open_net_channel(&node_id, &credential, &request.channel_id)
                    .await?;
                Some(net_tunnel::TunnelRelay::start(request.hosts, socket))
            }
        };
        // One hold for the capture and the tunnel together, before WebDriverAgent and Appium, so
        // the app's first requests are the session's. Every way out of this start drops it,
        // which lets the phone go and then ends the relay.
        let ios_route = match ios_proxies {
            None => None,
            Some(proxies) => {
                let tunnel = relay.as_ref().map(net_tunnel::TunnelRelay::dialer);
                let phone = proxies.hold(
                    udid,
                    capture.as_ref().map(|run| run.capture.clone()),
                    tunnel,
                )?;
                Some(IosRoute { phone, relay })
            }
        };
        // Every Android session starts from a phone pointed at nothing the Node left behind, so a
        // crashed session's proxy can never reach this one's listener (ADR-0025).
        if !ios {
            if let Some(network) = &self.network {
                if let Err(e) = network.restore_device(udid).await {
                    if net.is_some() {
                        return Err(e.context("putting the phone's network back"));
                    }
                    warn!(device = udid, error = %e, "could not check the phone's proxy setting");
                }
            }
        }
        // The CA goes in before Appium starts, so the app under test reads a store that has it
        // (docs/adr/0034). Emulators with root only; the answer says which.
        let ca = match (&capture, &self.network, &self.capture) {
            (Some(_), Some(network), Some((ca, _))) if !ios => {
                Some(network.install_ca(udid, ca, hub_reads_user_ca).await)
            }
            _ => None,
        };
        // Every app that trusts the store is now decrypted: keep the phone's own Google and
        // Android services out unless the session named its hosts. Also when a failed install's
        // mount could not be verified gone.
        if let (Some(install), Some(run)) = (&ca, &capture) {
            run.capture.set_system_trust(install.system_trust);
        }
        let ca = ca.map(|install| install.answer);
        let port = free_port().await?;
        let simulator = ios && crate::simulator::is_simulator(udid);
        let mut sim_ports = None;
        let (wda, appium_args) = if simulator {
            // XCUITest boots the simulator and builds WebDriverAgent for it itself (docs/adr/0039):
            // the Node's runner is a device build. The Node picks the ports, so it can show the
            // picture and take input while the session runs, and keeps each simulator's build in
            // a folder of its own, so only its first session builds.
            let (wda_port, mjpeg_port) = (free_port().await?, free_port().await?);
            sim_ports = Some((wda_port, mjpeg_port));
            let derived = sim_derived_data(udid);
            let mut extra = serde_json::Map::new();
            extra.insert("appium:wdaLocalPort".into(), json!(wda_port));
            extra.insert("appium:mjpegServerPort".into(), json!(mjpeg_port));
            extra.insert("appium:derivedDataPath".into(), json!(derived));
            extra.insert("appium:wdaLaunchTimeout".into(), json!(SIM_WDA_TIMEOUT_MS));
            extra.insert(
                "appium:wdaConnectionTimeout".into(),
                json!(SIM_WDA_TIMEOUT_MS),
            );
            (
                None,
                crate::wda::appium_args_with(&self.appium_args, extra)?,
            )
        } else if ios {
            let config = self.wda.clone().ok_or_else(|| {
                anyhow!("iOS WebDriver sessions need XENON_IOS_WDA_XCTESTRUN on this Node (native/ios-wda/build.sh)")
            })?;
            let wda_port = free_port().await?;
            let args =
                appium_args_with_wda(&self.appium_args, &format!("http://127.0.0.1:{wda_port}"))?;
            (Some((config, wda_port)), args)
        } else {
            (None, self.appium_args.clone())
        };
        let log = std::env::temp_dir().join(format!("xenon-appium-{udid}.log"));
        let log_file = std::fs::File::create(&log)?;
        let mut command = Process::new(&self.appium);
        command
            .args([
                "--address",
                "127.0.0.1",
                "--port",
                &port.to_string(),
                "--base-path",
                "/",
            ])
            .args(&appium_args)
            .stdin(Stdio::null())
            .stdout(log_file.try_clone()?)
            .stderr(log_file);
        let appium = ProcessTree::spawn(command, STOP_GRACE)
            .with_context(|| format!("starting {} (set XENON_APPIUM)", self.appium))?;
        // Kept even when the session fails to start: that is when it is wanted most.
        let mut debug_log = collect.as_ref().and_then(|(config, request)| {
            request.debug_log.then(|| {
                (
                    AppiumLog::new(&log, udid, &request.session_id, tunnel_id),
                    config.uploads.clone(),
                )
            })
        });
        // WebDriverAgent takes longer than Appium to come up; start both at once.
        // Each a child span of the session's start (docs/adr/0040).
        let start_wda = async {
            match &wda {
                Some((config, wda_port)) => Wda::start(config, udid, *wda_port)
                    .instrument(crate::telemetry::wda_start())
                    .await
                    .map(Some),
                None => Ok(None),
            }
        };
        // A stop of the device meanwhile ends the wait (a WebDriverAgent half started is
        // dropped, which ends its trees): Appium must not keep starting under a cleanup.
        let joined = tokio::select! {
            joined = async {
                tokio::join!(
                    wait_for_appium(udid, port, &log).instrument(crate::telemetry::appium_start()),
                    start_wda
                )
            } => Some(joined),
            () = ticket.cancelled() => None,
        };
        let Some((appium_ready, wda)) = joined else {
            appium.stop().await;
            keep_appium_log(debug_log.take()).await;
            return Err(NotAdmitted::Stopped.into());
        };
        let wda = match (appium_ready, wda) {
            (Ok(()), Ok(wda)) => wda,
            (Err(e), Ok(wda)) => {
                if let Some(wda) = wda {
                    wda.stop().await;
                }
                appium.stop().await;
                keep_appium_log(debug_log.take()).await;
                return Err(e);
            }
            // WebDriverAgent's reason is the more useful one when both failed.
            (_, Err(e)) => {
                appium.stop().await;
                keep_appium_log(debug_log.take()).await;
                return Err(e);
            }
        };
        // Stopped while Appium started: point nothing on the phone at a proxy a cleanup has
        // just put back.
        if *ticket.cancelled.borrow() {
            appium.stop().await;
            keep_appium_log(debug_log.take()).await;
            if let Some(wda) = wda {
                wda.stop().await;
            }
            return Err(NotAdmitted::Stopped.into());
        }
        // An iPhone's capture is served by its own port, already attached.
        let server = capture.as_ref().filter(|_| !ios).map(|run| {
            let c = run.capture.clone();
            Box::new(move |listener, dialer| c.serve(listener, dialer)) as net_tunnel::ProxyServer
        });
        let net = match (net, server) {
            (None, None) => Ok(None),
            (None, Some(server)) => self
                .network
                .clone()
                .expect("checked above")
                .start_capture(udid, server)
                .await
                .map(Some),
            (Some(request), server) => self
                .start_network(&node_id, &credential, udid, request, server)
                .await
                .map(Some),
        };
        let net = match net {
            Ok(net) => net,
            Err(e) => {
                appium.stop().await;
                keep_appium_log(debug_log.take()).await;
                if let Some(wda) = wda {
                    wda.stop().await;
                }
                return Err(e);
            }
        };
        let shots = collect.and_then(|(config, request)| {
            if !request.failure_screenshots {
                return None;
            }
            let capture = match (&wda, sim_ports) {
                (Some(wda), _) => Capture::Ios { wda_port: wda.port },
                // The session's own WebDriverAgent, once XCUITest has started it.
                (None, Some((wda_port, _))) => Capture::Ios { wda_port },
                (None, None) if ios => return None,
                (None, None) => Capture::Android {
                    adb: config.adb.clone(),
                },
            };
            Some(Arc::new(FailureShots::new(
                udid,
                &request.session_id,
                tunnel_id,
                capture,
                config.uploads,
            )))
        });
        match self.open_tunnel(&node_id, &credential, tunnel_id).await {
            Ok(socket) => {
                // A simulator has no usbmuxd instruments to sample (docs/adr/0039).
                let metrics = if simulator { None } else { metrics };
                let served = self.clone().serve(
                    udid,
                    ticket,
                    port,
                    socket,
                    appium,
                    wda,
                    logs.take(),
                    debug_log.take(),
                    shots,
                    net,
                    ios_route,
                    capture,
                    (ios, metrics),
                    sim_ports,
                    app,
                );
                match served {
                    Ok(()) => Ok(Started { port, ca }),
                    Err(unserved) => {
                        let Unserved {
                            error,
                            appium,
                            wda,
                            logs: kept,
                            debug_log,
                            net,
                            ios_route,
                            app,
                        } = *unserved;
                        warn!(device = udid, error = %error, "stopping a start that may not go live");
                        // The tunnel socket is already dropped: the Hub sees it close.
                        appium.stop().await;
                        drop(app);
                        keep_appium_log(debug_log).await;
                        if let Some(wda) = wda {
                            wda.stop().await;
                        }
                        if let Some(net) = net {
                            net.stop().await;
                        }
                        if let Some(route) = ios_route {
                            route.finish().await;
                        }
                        // Uploaded by `run` as a failed start's log.
                        *logs = kept;
                        Err(error)
                    }
                }
            }
            Err(e) => {
                appium.stop().await;
                keep_appium_log(debug_log.take()).await;
                if let Some(wda) = wda {
                    wda.stop().await;
                }
                if let Some(net) = net {
                    net.stop().await;
                }
                if let Some(route) = ios_route {
                    route.finish().await;
                }
                Err(e)
            }
        }
    }

    /// The session's CPU and memory sampler, when the Hub asked for one (ADR-0035).
    fn sampler(
        &self,
        udid: &str,
        ios: bool,
        request: Option<(crate::metrics::MetricsRequest, String)>,
    ) -> Option<crate::metrics::Sampler> {
        let (request, session_id) = request?;
        let evidence = self.evidence.as_ref()?;
        let uploads = evidence.uploads.clone();
        Some(if ios {
            crate::metrics::Sampler::ios(udid.to_string(), session_id, request, uploads)
        } else {
            crate::metrics::Sampler::android(
                evidence.adb.clone(),
                udid.to_string(),
                session_id,
                request,
                uploads,
            )
        })
    }

    /// Open the session's network channel and point the Android phone at its listeners.
    async fn start_network(
        &self,
        node_id: &str,
        credential: &str,
        udid: &str,
        request: NetworkRequest,
        capture: Option<net_tunnel::ProxyServer>,
    ) -> Result<NetSession> {
        let network = self
            .network
            .clone()
            .ok_or_else(|| anyhow!("this Node serves no network tunnels"))?;
        let socket = self
            .open_net_channel(node_id, credential, &request.channel_id)
            .await?;
        network.start(udid, request, socket, capture).await
    }

    /// The session's network channel to the Hub (ADR-0025).
    async fn open_net_channel(
        &self,
        node_id: &str,
        credential: &str,
        channel_id: &str,
    ) -> Result<HubSocket> {
        let mut channel = format!("{}{}", self.net_base, channel_id).into_client_request()?;
        channel
            .headers_mut()
            .insert("x-xenon-node-id", HeaderValue::from_str(node_id)?);
        channel.headers_mut().insert(
            "x-xenon-node-credential",
            HeaderValue::from_str(credential)?,
        );
        let (socket, _) = self
            .tls
            .connect(channel)
            .await
            .context("opening the network tunnel channel")?;
        Ok(socket)
    }

    /// Open the tunnel to the Hub for this session.
    async fn open_tunnel(
        &self,
        node_id: &str,
        credential: &str,
        tunnel_id: &str,
    ) -> Result<HubSocket> {
        let mut request = format!("{}{}", self.tunnel_base, tunnel_id).into_client_request()?;
        request
            .headers_mut()
            .insert("x-xenon-node-id", HeaderValue::from_str(node_id)?);
        request.headers_mut().insert(
            "x-xenon-node-credential",
            HeaderValue::from_str(credential)?,
        );
        let (socket, _) = self
            .tls
            .connect(request)
            .await
            .context("opening the Appium tunnel")?;
        Ok(socket)
    }

    /// Answer the Hub's WebDriver requests from Appium until the tunnel ends, then stop Appium.
    #[allow(clippy::too_many_arguments)]
    fn serve(
        self: Arc<Self>,
        udid: &str,
        ticket: &StartTicket,
        port: u16,
        socket: HubSocket,
        appium: ProcessTree,
        wda: Option<Wda>,
        logs: Option<(LogCapture, Arc<Uploads>)>,
        debug_log: Option<(AppiumLog, Arc<Uploads>)>,
        shots: Option<Arc<FailureShots>>,
        net: Option<NetSession>,
        ios_route: Option<IosRoute>,
        capture: Option<CaptureRun>,
        (ios, metrics): (bool, Option<(crate::metrics::MetricsRequest, String)>),
        sim_ports: Option<(u16, u16)>,
        app: Option<SessionApp>,
    ) -> Result<(), Box<Unserved>> {
        let tunnel_id = ticket.tunnel.as_str();
        // Held from the admission through the insert below, so a tunnel that ends at once still
        // finds (and stops) its own entry, and no stop or lease end falls in between.
        let mut running = self.running.lock().unwrap();
        if let Err(refused) = running.admit(tunnel_id, ticket.id, || {
            self.lease_current(udid, ticket.token)
        }) {
            drop(running);
            return Err(Box::new(Unserved {
                error: refused.into(),
                appium,
                wda,
                logs,
                debug_log,
                net,
                ios_route,
                app,
            }));
        }
        let metrics = self.sampler(udid, ios, metrics);
        if let Some((wda_port, mjpeg_port)) = sim_ports {
            crate::simulator::set_session_ports(udid, wda_port, mjpeg_port);
        }
        let (mut sink, mut inbound) = socket.split();
        // An iPhone session's WebDriverAgent: what is in front when the test quits is the app
        // to stop at the end (after the quit, WebDriverAgent no longer reports it).
        let wda_port = wda
            .as_ref()
            .map(|w| w.port)
            .or_else(|| crate::simulator::session_ports(udid).map(|(wda, _)| wda));

        let device = udid.to_string();
        let udid = udid.to_string();
        let key = tunnel_id.to_string();
        let me = self.clone();
        // Called inside the session's start span: commands the Hub sends no context for, and the
        // session's end, are traced under it.
        let trace = crate::telemetry::context(&tracing::Span::current());
        let session_trace = trace.clone();
        let task = tokio::spawn(async move {
            let (replies_tx, mut replies) = mpsc::channel::<TunnelResponse>(64);
            let outcome: Result<()> = async {
                loop {
                    tokio::select! {
                        Some(reply) = replies.recv() => {
                            sink.send(WsMessage::Text(serde_json::to_string(&reply)?)).await?;
                        }
                        message = inbound.next() => match message {
                            None | Some(Ok(WsMessage::Close(_))) => return Ok(()),
                            Some(Err(e)) => return Err(e.into()),
                            Some(Ok(WsMessage::Text(text))) => {
                                let request: TunnelRequest = match serde_json::from_str(&text) {
                                    Ok(r) => r,
                                    Err(e) => { warn!(error = %e, "ignoring malformed tunnel request"); continue }
                                };
                                // Each request runs on its own, so a slow command never blocks others.
                                let replies = replies_tx.clone();
                                let shots = shots.clone();
                                let quitting = wda_port
                                    .filter(|_| is_session_delete(&request.method, &request.path));
                                let device = udid.clone();
                                let parent = crate::telemetry::context_of(request.trace.as_ref())
                                    .or_else(|| session_trace.clone());
                                let span = crate::telemetry::command(parent, &request.method, &request.path);
                                tokio::spawn(async move {
                                    if let Some(wda) = quitting {
                                        remember_foreground(&device, wda).await;
                                    }
                                    let reply = answer(port, request, shots).instrument(span.clone()).await;
                                    crate::telemetry::command_reply(&span, reply.status, &reply.body);
                                    drop(span);
                                    let _ = replies.send(reply).await;
                                });
                            }
                            Some(Ok(_)) => {}
                        },
                    }
                }
            }
            .await;
            match outcome {
                Ok(()) => info!(device = udid, "Appium tunnel closed by Hub"),
                Err(e) => warn!(device = udid, error = %e, "Appium tunnel stopped"),
            }
            // Nothing to stop if stop(), stop_device() or close_all() got here first.
            let (_, gone) = me
                .running
                .lock()
                .unwrap()
                .stop_where(|tunnel, _| tunnel == key);
            gone.await;
        });
        running.live.insert(
            tunnel_id.to_string(),
            Running {
                device,
                task: task.abort_handle(),
                trace,
                appium,
                wda,
                logs,
                debug_log,
                net,
                ios_route,
                capture,
                metrics,
                app,
            },
        );
        Ok(())
    }
}

/// Upload Appium's log once Appium has stopped; nothing when the test did not ask for it. Called
/// when a start fails: the upload is traced on its own, so the start's span ends with the start.
async fn keep_appium_log(log: Option<(AppiumLog, Arc<Uploads>)>) {
    if let Some((log, uploads)) = log {
        log.finish(uploads)
            .instrument(crate::telemetry::after_failed_start())
            .await;
    }
}

/// Wait until Appium on `port` answers its status endpoint.
async fn wait_for_appium(udid: &str, port: u16, log: &std::path::Path) -> Result<()> {
    let started = Instant::now();
    loop {
        if let Ok(r) = http::request(port, "GET", "/status", None, Duration::from_secs(2)).await {
            if r.status == 200 {
                break;
            }
        }
        if started.elapsed() > Duration::from_secs(90) {
            bail!("Appium did not start within 90 s; see {}", log.display());
        }
        sleep(Duration::from_millis(300)).await;
    }
    info!(
        device = udid,
        port,
        ms = started.elapsed().as_millis() as u64,
        "Appium ready"
    );
    Ok(())
}

/// `DELETE /session/<id>`: the test's quit.
fn is_session_delete(method: &str, path: &str) -> bool {
    let parts: Vec<&str> = path
        .split('?')
        .next()
        .unwrap_or("")
        .split('/')
        .filter(|p| !p.is_empty())
        .collect();
    method.eq_ignore_ascii_case("DELETE") && parts.len() == 2 && parts[0] == "session"
}

/// Before a test's quit, note the iOS app in front as the one to stop at the session's end,
/// unless the Hub already named one.
async fn remember_foreground(device: &str, wda: u16) {
    if !matches!(
        APPS_TO_STOP.lock().unwrap().get(device),
        Some(AppToStop::Ios(None))
    ) {
        return;
    }
    let found = tokio::time::timeout(Duration::from_secs(5), crate::ios::foreground_app(wda)).await;
    if let Ok(Ok(Some(bundle))) = found {
        if let Some(AppToStop::Ios(slot @ None)) = APPS_TO_STOP.lock().unwrap().get_mut(device) {
            *slot = Some(bundle);
        }
    }
}

async fn answer(
    port: u16,
    request: TunnelRequest,
    shots: Option<Arc<FailureShots>>,
) -> TunnelResponse {
    let response = forward(port, &request).await;
    // The Hub's own requests (a self-healing probe) fail as part of their job: no evidence.
    let shots = shots.filter(|_| request.evidence != Some(false));
    if let Some(shots) = shots {
        if wants_shot(
            &request.method,
            &request.path,
            response.status,
            &response.body,
        ) {
            // Before the reply: a failing test usually quits next, and the screen goes with it.
            let signature =
                failure_signature(&request.method, &request.path, request.body.as_deref());
            shots.take(request.id, signature).await;
        }
    }
    response
}

async fn forward(port: u16, request: &TunnelRequest) -> TunnelResponse {
    let refuse = |status: u16, error: &str, message: String| TunnelResponse {
        id: request.id,
        status,
        body: json!({ "value": { "error": error, "message": message, "stacktrace": "" } })
            .to_string(),
    };
    if !matches!(request.method.as_str(), "GET" | "POST" | "DELETE") || !allowed_path(&request.path)
    {
        return refuse(
            403,
            "unknown command",
            format!("{} {} is not forwarded", request.method, request.path),
        );
    }
    match http::request(
        port,
        &request.method,
        &request.path,
        request.body.as_deref(),
        REQUEST_TIMEOUT,
    )
    .await
    {
        Ok(r) => TunnelResponse {
            id: request.id,
            status: r.status,
            body: r.body,
        },
        Err(e) => refuse(
            502,
            "unknown error",
            format!("Appium on the Node did not answer: {e}"),
        ),
    }
}

pub async fn free_port() -> Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    Ok(listener.local_addr()?.port())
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
    fn forwards_only_webdriver_paths() {
        assert!(allowed_path("/session"));
        assert!(allowed_path("/session/abc/element/1/click"));
        assert!(allowed_path("/status"));
        assert!(!allowed_path("/appium/sessions"));
        assert!(!allowed_path("/session/../appium"));
        assert!(!allowed_path("/"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_device_stop_waits_for_a_tree_its_tunnel_already_started_stopping() {
        use crate::process_tree::test_support::{self, alive};
        let dir = tempfile::tempdir().unwrap();
        // Ignores SIGTERM, so stopping takes the whole (short) grace period.
        let appium = ProcessTree::spawn(
            test_support::fake_appium(dir.path(), "stubborn"),
            Duration::from_millis(800),
        )
        .unwrap();
        let (_, helper) = test_support::pids(dir.path()).await;
        let mut sessions = Sessions::default();
        sessions.live.insert(
            "t1".into(),
            Running {
                device: "dev".into(),
                task: tokio::spawn(std::future::pending::<()>()).abort_handle(),
                trace: None,
                appium,
                wda: None,
                logs: None,
                debug_log: None,
                net: None,
                ios_route: None,
                capture: None,
                metrics: None,
                app: None,
            },
        );
        // The Hub closed the tunnel: its task starts the stop (and may be aborted mid-wait).
        let (_, gone) = sessions.stop_where(|tunnel, _| tunnel == "t1");
        drop(gone);
        assert!(alive(helper));
        // A cleanup of the device arrives meanwhile and must not proceed before the helper exits.
        let (count, gone) = sessions.stop_where(|_, device| device == "dev");
        assert_eq!(count, 1);
        gone.await;
        assert!(
            !alive(helper),
            "the device stop returned before the helper exited"
        );
        assert_eq!(sessions.stop_where(|_, _| true).0, 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn only_the_first_stop_of_a_session_ends_what_belongs_to_it() {
        use crate::process_tree::test_support;
        let automation = Automation::new(
            "/nonexistent/appium".into(),
            Vec::new(),
            None,
            "ws://hub/ws/nodes",
            crate::tls::HubTls::plain(),
        );
        let dirs: Vec<_> = (0..2).map(|_| tempfile::tempdir().unwrap()).collect();
        let live = |dir: &tempfile::TempDir| Running {
            device: "dev".into(),
            task: tokio::spawn(std::future::pending::<()>()).abort_handle(),
            trace: None,
            appium: ProcessTree::spawn(
                test_support::fake_appium(dir.path(), "plain"),
                Duration::from_millis(800),
            )
            .unwrap(),
            wda: None,
            logs: None,
            debug_log: None,
            net: None,
            ios_route: None,
            capture: None,
            metrics: None,
            app: None,
        };
        let stop = |tunnel: &str| Command {
            command_id: "c".into(),
            command_type: xenon_proto::CommandType::AutomationStop,
            device_udid: "dev".into(),
            fencing_token: "0".into(),
            deadline: "2099-01-01T00:00:00Z".into(),
            params: object(json!({ "tunnel_id": tunnel })),
        };
        automation
            .running
            .lock()
            .unwrap()
            .live
            .insert("t1".into(), live(&dirs[0]));
        // The Hub closes the tunnel before it sends the stop: the tree is already stopping.
        let (_, gone) = automation
            .running
            .lock()
            .unwrap()
            .stop_where(|tunnel, _| tunnel == "t1");
        gone.await;
        let (result, ended) = automation.stop(&stop("t1")).await;
        assert!(result.error.is_none());
        assert!(ended, "the session's own stop ends it");
        assert!(
            !automation.stop(&stop("t1")).await.1,
            "a duplicate stop ends nothing"
        );
        assert!(
            !automation.stop(&stop("never-ran")).await.1,
            "a stop for no session ends nothing"
        );

        // A stop that arrives only after the next session on the device has started.
        automation
            .running
            .lock()
            .unwrap()
            .live
            .insert("t2".into(), live(&dirs[1]));
        let (_, gone) = {
            let mut sessions = automation.running.lock().unwrap();
            sessions.unclaimed.push_back("t0".into());
            sessions.stop_where(|_, _| false)
        };
        gone.await;
        assert!(
            !automation.stop(&stop("t0")).await.1,
            "a late stop leaves the live session's shaping alone"
        );
        let (_, ended) = automation.stop(&stop("t2")).await;
        assert!(ended);
    }

    #[test]
    fn a_quit_is_a_delete_of_the_session_itself() {
        assert!(is_session_delete("DELETE", "/session/abc"));
        assert!(is_session_delete("delete", "/session/abc/"));
        assert!(!is_session_delete("DELETE", "/session/abc/window"));
        assert!(!is_session_delete("GET", "/session/abc"));
        assert!(!is_session_delete("DELETE", "/sessions"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_device_stop_waits_for_the_ios_sessions_webdriveragent_too() {
        use crate::process_tree::test_support::{self, alive};
        let dirs: Vec<_> = (0..3).map(|_| tempfile::tempdir().unwrap()).collect();
        let tree = |dir: &tempfile::TempDir, mode| {
            ProcessTree::spawn(
                test_support::fake_appium(dir.path(), mode),
                Duration::from_millis(800),
            )
            .unwrap()
        };
        let appium = tree(&dirs[0], "plain");
        // xcodebuild ignoring SIGTERM, so the stop has to wait for the SIGKILL.
        let wda = Wda::from_trees(1, tree(&dirs[1], "stubborn"), tree(&dirs[2], "plain"));
        let mut helpers = Vec::new();
        for dir in &dirs {
            helpers.push(test_support::pids(dir.path()).await.1);
        }
        let mut sessions = Sessions::default();
        sessions.live.insert(
            "t1".into(),
            Running {
                device: "iphone".into(),
                task: tokio::spawn(std::future::pending::<()>()).abort_handle(),
                trace: None,
                appium,
                wda: Some(wda),
                logs: None,
                debug_log: None,
                net: None,
                ios_route: None,
                capture: None,
                metrics: None,
                app: None,
            },
        );
        let (count, gone) = sessions.stop_where(|_, device| device == "iphone");
        assert_eq!(count, 1);
        gone.await;
        for helper in helpers {
            assert!(!alive(helper), "a helper outlived the device stop");
        }
    }

    #[tokio::test]
    async fn refuses_an_ios_session_without_a_webdriveragent_to_run() {
        let automation = Arc::new(Automation::new(
            "/nonexistent/appium".into(),
            Vec::new(),
            None,
            "ws://hub/ws/nodes",
            crate::tls::HubTls::plain(),
        ));
        automation.set_identity("node", "secret");
        let ticket = automation.reserve("t1", "iphone", 0).unwrap();
        let error = automation
            .clone()
            .run("iphone", &ticket, true, None, None, None, None, None)
            .await
            .unwrap_err();
        assert!(
            format!("{error:#}").contains("XENON_IOS_WDA_XCTESTRUN"),
            "{error:#}"
        );
        // Android sessions are unaffected: they get as far as starting Appium.
        let ticket = automation.reserve("t2", "pixel", 0).unwrap();
        let error = automation
            .clone()
            .run("pixel", &ticket, false, None, None, None, None, None)
            .await
            .unwrap_err();
        assert!(format!("{error:#}").contains("XENON_APPIUM"), "{error:#}");
    }

    /// An Automation that captures, with a per-phone proxy for `udid`, set up against this CA
    /// when `set_up`.
    fn ios_capturing(
        udid: &str,
        set_up: bool,
    ) -> (
        Arc<Automation>,
        Arc<crate::ios_listener::PhoneProxies>,
        tempfile::TempDir,
    ) {
        ios_node(udid, set_up, false, "ws://hub/ws/nodes")
    }

    /// `ios_capturing` with private routing through the phones' proxies (`allow_private`) and
    /// the Hub at `hub_url`.
    fn ios_node(
        udid: &str,
        set_up: bool,
        allow_private: bool,
        hub_url: &str,
    ) -> (
        Arc<Automation>,
        Arc<crate::ios_listener::PhoneProxies>,
        tempfile::TempDir,
    ) {
        let dir = tempfile::tempdir().unwrap();
        let ca = crate::capture::CaptureCa::load_or_create(&dir.path().join("node.json")).unwrap();
        let port = crate::ios_listener::test_ports(1);
        let mut registry =
            crate::ios_proxy::Registry::load(&dir.path().join("node.ios-proxy.json"))
                .unwrap()
                .with_ports(port..=port);
        if set_up {
            registry.reset(udid, &crate::ios_proxy::ca_sha256(&ca));
            registry.pac_served(udid, "127.0.0.1".parse().unwrap(), chrono::Utc::now());
        } else {
            registry.port_for(udid).unwrap();
        }
        let registry = Arc::new(Mutex::new(registry));
        let config = Arc::new(crate::ios_proxy::IosProxyConfig {
            bind: "127.0.0.1".parse().unwrap(),
            allow: vec!["127.0.0.0/8".parse().unwrap()],
            ports: port..=port,
            pac_port: 0,
            allow_private,
        });
        let proxies = crate::ios_listener::PhoneProxies::start(config, registry.clone());
        let automation = Automation::new(
            "/nonexistent/appium".into(),
            Vec::new(),
            None,
            hub_url,
            crate::tls::HubTls::plain(),
        )
        .with_capture(ca, crate::capture::client_config(&[]).unwrap())
        .with_ios_capture(proxies.clone(), registry);
        automation.set_identity("node", "secret");
        (Arc::new(automation), proxies, dir)
    }

    fn ios_capture_start(udid: &str) -> Command {
        Command {
            command_id: "c1".into(),
            command_type: xenon_proto::CommandType::AutomationStart,
            device_udid: udid.into(),
            fencing_token: "0".into(),
            deadline: "2099-01-01T00:00:00Z".into(),
            params: object(json!({
                "tunnel_id": "t1",
                "platform": "ios",
                "session_id": "s-1",
                "capture": {},
            })),
        }
    }

    /// A capturing iOS session never starts uncaptured: a phone that has not fetched its PAC
    /// file against this CA, a simulator, or a Node without per-phone proxies is refused before
    /// anything starts.
    #[tokio::test]
    async fn an_ios_capture_on_a_phone_not_set_up_is_refused() {
        let udid = "00008150-NOTSETUP";
        let (automation, _proxies, _dir) = ios_capturing(udid, false);
        let result = automation.clone().start(&ios_capture_start(udid)).await;
        let error = result.error.expect("refused");
        assert!(error.message.contains(IOS_NOT_SET_UP), "{}", error.message);
        assert_eq!(
            IOS_NOT_SET_UP,
            "this iPhone is not set up for network capture"
        );

        let simulator = "SIM-CAPTURE-REFUSED";
        crate::simulator::mark_for_test(simulator);
        let (automation, _proxies, _dir) = ios_capturing(simulator, true);
        let error = automation
            .clone()
            .start(&ios_capture_start(simulator))
            .await
            .error
            .expect("refused");
        assert!(error.message.contains(IOS_NOT_SET_UP), "{}", error.message);

        // Capturing, but no per-phone proxies on this Node (XENON_IOS_CAPTURE_BIND unset).
        let dir = tempfile::tempdir().unwrap();
        let ca = crate::capture::CaptureCa::load_or_create(&dir.path().join("node.json")).unwrap();
        let automation = Automation::new(
            "/nonexistent/appium".into(),
            Vec::new(),
            None,
            "ws://hub/ws/nodes",
            crate::tls::HubTls::plain(),
        )
        .with_capture(ca, crate::capture::client_config(&[]).unwrap());
        automation.set_identity("node", "secret");
        let error = Arc::new(automation)
            .start(&ios_capture_start(udid))
            .await
            .error
            .expect("refused");
        assert!(error.message.contains(IOS_NOT_SET_UP), "{}", error.message);
    }

    /// A set-up phone is attached before WebDriverAgent starts, and a start that then fails
    /// leaves it attached to nothing.
    #[tokio::test]
    async fn a_set_up_iphone_is_captured_from_before_webdriveragent_and_released_on_failure() {
        let udid = "00008150-SETUP";
        let (automation, proxies, _dir) = ios_capturing(udid, true);
        let dir = tempfile::tempdir().unwrap();
        let ca = crate::capture::CaptureCa::load_or_create(&dir.path().join("n.json")).unwrap();
        let other = || {
            let config = crate::capture::parse_config(&object(json!({ "capture": {} })))
                .unwrap()
                .unwrap();
            crate::capture::Capture::new(
                "other",
                config,
                ca.clone(),
                crate::capture::client_config(&[]).unwrap(),
            )
            .unwrap()
        };
        // The attach comes before WebDriverAgent: a phone held by another capture fails there.
        let held = proxies.attach(udid, other()).unwrap();
        let error = automation
            .clone()
            .start(&ios_capture_start(udid))
            .await
            .error
            .expect("refused");
        assert!(error.message.contains("already held"), "{}", error.message);
        drop(held);

        let error = automation
            .clone()
            .start(&ios_capture_start(udid))
            .await
            .error
            .expect("no WebDriverAgent here");
        // Past the capture: it failed for want of WebDriverAgent.
        assert!(
            error.message.contains("XENON_IOS_WDA_XCTESTRUN"),
            "{}",
            error.message
        );
        drop(
            proxies
                .attach(udid, other())
                .expect("the failed start let the phone go"),
        );
    }

    /// A fake Hub for network channels: says when a channel opens and when it closes.
    async fn net_hub() -> (String, mpsc::UnboundedReceiver<&'static str>) {
        let hub = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws/nodes", hub.local_addr().unwrap());
        let (events, seen) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Ok((tcp, _)) = hub.accept().await {
                let events = events.clone();
                tokio::spawn(async move {
                    let Ok(mut ws) = tokio_tungstenite::accept_async(tcp).await else {
                        return;
                    };
                    let _ = events.send("opened");
                    while let Some(Ok(message)) = ws.next().await {
                        if message.is_close() {
                            break;
                        }
                    }
                    let _ = events.send("closed");
                });
            }
        });
        (url, seen)
    }

    async fn next_event(seen: &mut mpsc::UnboundedReceiver<&'static str>) -> &'static str {
        tokio::time::timeout(Duration::from_secs(10), seen.recv())
            .await
            .expect("the fake Hub saw nothing")
            .expect("the fake Hub stopped")
    }

    fn ios_tunnel_start(udid: &str, network: Value, capture: bool) -> Command {
        let mut params = json!({
            "tunnel_id": "t1",
            "platform": "ios",
            "session_id": "s-1",
            "network": network,
        });
        if capture {
            params["capture"] = json!({});
        }
        Command {
            command_id: "c1".into(),
            command_type: xenon_proto::CommandType::AutomationStart,
            device_udid: udid.into(),
            fencing_token: "0".into(),
            deadline: "2099-01-01T00:00:00Z".into(),
            params: object(params),
        }
    }

    fn tunnel_request() -> Value {
        json!({ "channel_id": "n-1", "hosts": ["staging.corp:443"] })
    }

    /// A Mac Node with no adb serves an iPhone's tunnel: the channel opens and the phone is held
    /// before WebDriverAgent, and a start that fails after it closes the channel and lets the
    /// phone go.
    #[tokio::test]
    async fn an_iphone_tunnel_starts_without_adb() {
        let udid = "00008150-TUNNEL";
        let (hub_url, mut seen) = net_hub().await;
        let (automation, proxies, _dir) = ios_node(udid, true, true, &hub_url);
        assert!(automation.network.is_none());
        // Held by another session: the hold is refused, and the channel opened for it closed.
        let (other, _far) = net_tunnel::TunnelDialer::fake(&["other.corp:443"]);
        let held = proxies.hold(udid, None, Some(other)).unwrap();
        let error = automation
            .clone()
            .start(&ios_tunnel_start(udid, tunnel_request(), false))
            .await
            .error
            .expect("refused");
        assert!(error.message.contains("already held"), "{}", error.message);
        assert_eq!(next_event(&mut seen).await, "opened");
        assert_eq!(next_event(&mut seen).await, "closed");
        drop(held);

        let error = automation
            .clone()
            .start(&ios_tunnel_start(udid, tunnel_request(), false))
            .await
            .error
            .expect("no WebDriverAgent here");
        // Past the tunnel: it failed for want of WebDriverAgent.
        assert!(
            error.message.contains("XENON_IOS_WDA_XCTESTRUN"),
            "{}",
            error.message
        );
        assert_eq!(next_event(&mut seen).await, "opened");
        assert_eq!(next_event(&mut seen).await, "closed");
        let (next, _far) = net_tunnel::TunnelDialer::fake(&["next.corp:443"]);
        drop(
            proxies
                .hold(udid, None, Some(next))
                .expect("the failed start let the phone go"),
        );
    }

    /// The phone sends localhost straight to itself and has no switch for the proxy: an iPhone
    /// tunnel is its proxy only, and each refusal says which rule it broke.
    #[tokio::test]
    async fn an_iphone_tunnel_with_ports_or_without_its_proxy_is_refused() {
        let udid = "00008150-PORTS";
        let (hub_url, mut seen) = net_hub().await;
        let (automation, _proxies, _dir) = ios_node(udid, true, true, &hub_url);
        for (network, says) in [
            (
                json!({ "channel_id": "n-1", "hosts": ["staging.corp:443"], "ports": [3000] }),
                "network ports are not available on iOS",
            ),
            (
                json!({ "channel_id": "n-1", "hosts": ["staging.corp:443"], "ports": [3000], "proxy": false }),
                "network ports are not available on iOS",
            ),
            (
                json!({ "channel_id": "n-1", "hosts": ["staging.corp:443"], "proxy": false }),
                IOS_TUNNEL_NEEDS_PROXY,
            ),
        ] {
            let error = automation
                .clone()
                .start(&ios_tunnel_start(udid, network, false))
                .await
                .error
                .expect("refused");
            assert_eq!(error.code, "invalid_params", "{}", error.message);
            assert!(error.message.contains(says), "{}", error.message);
        }
        assert!(seen.try_recv().is_err(), "a channel was opened");
    }

    /// Not set up, set up with private routing off, or a Node with no per-phone proxies: refused
    /// before the channel opens.
    #[tokio::test]
    async fn an_iphone_tunnel_on_a_phone_not_set_up_is_refused() {
        assert_eq!(
            IOS_NOT_SET_UP_FOR_ROUTING,
            "the iPhone is not set up for network routing (xenon-node ios-capture-setup)"
        );
        let udid = "00008150-NOROUTE";
        let (hub_url, mut seen) = net_hub().await;
        for (set_up, private) in [(false, true), (true, false)] {
            let (automation, _proxies, _dir) = ios_node(udid, set_up, private, &hub_url);
            for capture in [false, true] {
                let error = automation
                    .clone()
                    .start(&ios_tunnel_start(udid, tunnel_request(), capture))
                    .await
                    .error
                    .expect("refused");
                // The capture check runs first: a capturing start on a phone not set up is
                // refused as capture's.
                let expected = if capture && !set_up {
                    IOS_NOT_SET_UP
                } else {
                    IOS_NOT_SET_UP_FOR_ROUTING
                };
                assert_eq!(error.message, expected);
                assert_eq!(error.code, "automation_failed");
            }
        }
        let simulator = "SIM-TUNNEL-REFUSED";
        crate::simulator::mark_for_test(simulator);
        let (automation, _proxies, _dir) = ios_node(simulator, true, true, &hub_url);
        let error = automation
            .clone()
            .start(&ios_tunnel_start(simulator, tunnel_request(), false))
            .await
            .error
            .expect("refused");
        assert!(
            error.message.contains(IOS_NOT_SET_UP_FOR_ROUTING),
            "{}",
            error.message
        );
        let automation = Automation::new(
            "/nonexistent/appium".into(),
            Vec::new(),
            None,
            &hub_url,
            crate::tls::HubTls::plain(),
        );
        automation.set_identity("node", "secret");
        let error = Arc::new(automation)
            .start(&ios_tunnel_start(udid, tunnel_request(), false))
            .await
            .error
            .expect("refused");
        assert!(
            error.message.contains(IOS_NOT_SET_UP_FOR_ROUTING),
            "{}",
            error.message
        );
        assert!(seen.try_recv().is_err(), "a channel was opened");
    }

    /// Capture and tunnel on one iPhone take one hold with both: a second would find the phone
    /// held by the first.
    #[tokio::test]
    async fn an_iphone_tunnel_and_capture_hold_the_phone_together() {
        let udid = "00008150-BOTH";
        let (hub_url, mut seen) = net_hub().await;
        let (automation, proxies, _dir) = ios_node(udid, true, true, &hub_url);
        let error = automation
            .clone()
            .start(&ios_tunnel_start(udid, tunnel_request(), true))
            .await
            .error
            .expect("no WebDriverAgent here");
        assert!(
            error.message.contains("XENON_IOS_WDA_XCTESTRUN"),
            "{}",
            error.message
        );
        assert_eq!(next_event(&mut seen).await, "opened");
        assert_eq!(next_event(&mut seen).await, "closed");
        let (next, _far) = net_tunnel::TunnelDialer::fake(&["next.corp:443"]);
        drop(
            proxies
                .hold(udid, None, Some(next))
                .expect("the failed start let the phone go"),
        );
    }

    /// The session's end lets the iPhone go before the stop is done (a cleanup waits on it),
    /// whether or not its HAR has anywhere to go.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_session_end_lets_the_iphone_go_before_the_stop_is_done() {
        use crate::process_tree::test_support;
        let udid = "00008150-ENDS";
        let (_automation, proxies, dir) = ios_capturing(udid, true);
        let ca = crate::capture::CaptureCa::load_or_create(&dir.path().join("node.json")).unwrap();
        let new_capture = |id: &str| {
            let config = crate::capture::parse_config(&object(json!({ "capture": {} })))
                .unwrap()
                .unwrap();
            crate::capture::Capture::new(
                id,
                config,
                ca.clone(),
                crate::capture::client_config(&[]).unwrap(),
            )
            .unwrap()
        };
        let capture = new_capture("s-1");
        let phone = proxies.hold(udid, Some(capture.clone()), None).unwrap();
        let appium_dir = tempfile::tempdir().unwrap();
        let mut sessions = Sessions::default();
        sessions.live.insert(
            "t1".into(),
            Running {
                device: udid.into(),
                task: tokio::spawn(std::future::pending::<()>()).abort_handle(),
                trace: None,
                appium: ProcessTree::spawn(
                    test_support::fake_appium(appium_dir.path(), "plain"),
                    Duration::from_millis(800),
                )
                .unwrap(),
                wda: None,
                logs: None,
                debug_log: None,
                net: None,
                ios_route: Some(IosRoute { phone, relay: None }),
                capture: Some(CaptureRun {
                    capture: capture.clone(),
                    session_id: "s-1".into(),
                    uploads: None,
                }),
                metrics: None,
                app: None,
            },
        );
        assert!(proxies.attach(udid, new_capture("other")).is_err());
        let (count, gone) = sessions.stop_where(|_, device| device == udid);
        assert_eq!(count, 1);
        gone.await;
        assert!(capture.is_closed());
        // No traffic reached the phone's port during the session: the HAR says so.
        assert_eq!(
            capture.har()["log"]["comment"],
            format!(
                "{} {}",
                crate::capture::NO_TRAFFIC,
                crate::capture::OPENED_BEFORE
            )
        );
        drop(
            proxies
                .attach(udid, new_capture("next"))
                .expect("the phone is free once the stop is done"),
        );
    }

    /// A tunnel-only iPhone session's end lets the phone go and closes its channel before the
    /// stop is done.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_session_end_lets_the_iphone_go_and_closes_its_tunnel() {
        use crate::process_tree::test_support;
        let udid = "00008150-TUNNEL-ENDS";
        let (hub_url, mut seen) = net_hub().await;
        let (_automation, proxies, _dir) = ios_node(udid, true, true, &hub_url);
        let (socket, _) = crate::tls::HubTls::plain()
            .connect(format!("{hub_url}/net/n-1"))
            .await
            .unwrap();
        assert_eq!(next_event(&mut seen).await, "opened");
        let relay = net_tunnel::TunnelRelay::start(
            vec![net_tunnel::HostRule::parse("staging.corp:443").unwrap()],
            socket,
        );
        let phone = proxies.hold(udid, None, Some(relay.dialer())).unwrap();
        let appium_dir = tempfile::tempdir().unwrap();
        let mut sessions = Sessions::default();
        sessions.live.insert(
            "t1".into(),
            Running {
                device: udid.into(),
                task: tokio::spawn(std::future::pending::<()>()).abort_handle(),
                trace: None,
                appium: ProcessTree::spawn(
                    test_support::fake_appium(appium_dir.path(), "plain"),
                    Duration::from_millis(800),
                )
                .unwrap(),
                wda: None,
                logs: None,
                debug_log: None,
                net: None,
                ios_route: Some(IosRoute {
                    phone,
                    relay: Some(relay),
                }),
                capture: None,
                metrics: None,
                app: None,
            },
        );
        let (count, gone) = sessions.stop_where(|_, device| device == udid);
        assert_eq!(count, 1);
        gone.await;
        assert_eq!(next_event(&mut seen).await, "closed");
        let (next, _far) = net_tunnel::TunnelDialer::fake(&["next.corp:443"]);
        drop(
            proxies
                .hold(udid, None, Some(next))
                .expect("the phone is free once the stop is done"),
        );
    }

    /// docs/adr/0040: the span of an automation.start joins the Hub's create span named in its
    /// `trace`, and a failed start is an error.
    #[tokio::test(flavor = "current_thread")]
    async fn the_start_span_is_a_child_of_the_hubs_create() {
        use opentelemetry::trace::{SpanId, TraceId};
        use opentelemetry_sdk::trace::{InMemorySpanExporter, SdkTracerProvider};
        use tracing_subscriber::layer::SubscriberExt;
        let exporter = InMemorySpanExporter::default();
        let provider = SdkTracerProvider::builder()
            .with_simple_exporter(exporter.clone())
            .build();
        let subscriber =
            tracing_subscriber::registry().with(crate::telemetry::otel_layer(&provider));
        // Current-thread runtime: the thread's default subscriber sees every poll.
        let _guard = tracing::subscriber::set_default(subscriber);
        let automation = Arc::new(Automation::new(
            "/nonexistent/appium".into(),
            Vec::new(),
            None,
            "ws://hub/ws/nodes",
            crate::tls::HubTls::plain(),
        ));
        automation.set_identity("node", "secret");
        let command = Command {
            command_id: "c1".into(),
            command_type: xenon_proto::CommandType::AutomationStart,
            device_udid: "iphone".into(),
            fencing_token: "7".into(),
            deadline: "2099-01-01T00:00:00Z".into(),
            params: object(json!({
                "tunnel_id": "t1",
                "platform": "ios",
                "session_id": "s-1",
                "trace": {
                    "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
                }
            })),
        };
        let result = automation.clone().start(&command).await;
        assert!(result.error.is_some());
        let spans = exporter.get_finished_spans().unwrap();
        let start = spans
            .iter()
            .find(|s| s.name == "xenon.node.automation.start")
            .unwrap_or_else(|| panic!("{spans:?}"));
        assert_eq!(
            start.span_context.trace_id(),
            TraceId::from_hex("4bf92f3577b34da6a3ce929d0e0e4736").unwrap()
        );
        assert_eq!(
            start.parent_span_id,
            SpanId::from_hex("00f067aa0ba902b7").unwrap()
        );
        assert!(matches!(
            start.status,
            opentelemetry::trace::Status::Error { .. }
        ));
        let attr = |k: &str| {
            start
                .attributes
                .iter()
                .find(|kv| kv.key.as_str() == k)
                .map(|kv| kv.value.to_string())
        };
        assert_eq!(attr("xenon.session_id").as_deref(), Some("s-1"));
        assert_eq!(attr("xenon.device.platform").as_deref(), Some("ios"));
        // Nothing of the identity's credential on any span.
        assert!(!format!("{spans:?}").contains("secret"));
    }

    #[test]
    fn derives_the_tunnel_prefix_from_the_node_endpoint() {
        assert_eq!(
            tunnel_base("ws://hub:4723/ws/nodes"),
            "ws://hub:4723/ws/nodes/tunnel/"
        );
    }

    /// ADR-0049: a start carrying a profile shapes before Appium, and when Appium then fails
    /// to start, no automation.stop follows, so the start itself takes the profile back.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_start_that_shaped_and_failed_takes_its_profile_back() {
        let udid = "VPNFAIL";
        let phone = crate::vpn_shaping::tests::Phone::new();
        crate::vpn_shaping::note_device(udid, "10", "arm64-v8a");
        let state = phone.dir.path().join("node.json");
        let cleaner = Arc::new(crate::cleanup::Cleaner::new(
            phone.adb.clone(),
            "x".into(),
            Vec::new(),
            crate::cleanup::Cleaner::baseline_path(&state),
        ));
        let command = |token: &str, params: Value| Command {
            command_id: "c1".into(),
            command_type: xenon_proto::CommandType::AutomationStart,
            device_udid: udid.into(),
            fencing_token: token.into(),
            deadline: "2099-01-01T00:00:00Z".into(),
            params: object(params),
        };
        let mut book = crate::leases::LeaseBook::default();
        let mut grant = command("7", json!({"lease_id": "l7"}));
        grant.command_type = xenon_proto::CommandType::LeaseGrant;
        book.apply(&grant);
        let profiles = Arc::new(
            crate::network_profile::NetworkProfiles::new(
                phone.adb.clone(),
                Arc::new(Mutex::new(book)),
                Arc::default(),
                cleaner,
                &state,
            )
            .with_vpn(phone.shaper()),
        );
        let automation = Arc::new(Automation::new(
            "/nonexistent/appium".into(),
            Vec::new(),
            None,
            "ws://hub/ws/nodes",
            crate::tls::HubTls::plain(),
        ));
        automation.set_identity("node", "secret");
        let start = command(
            "7",
            json!({"tunnel_id": "t1", "platform": "android", "app_package": "com.example.app",
                   "network_profile": "3G"}),
        );
        let failed = automation
            .clone()
            .start_with(&start, Some(profiles.clone()), None)
            .await;
        assert_eq!(failed.error.unwrap().code, "automation_failed");
        assert_eq!(
            phone.log().matches("--es op start").count(),
            1,
            "shaped before Appium was tried"
        );
        assert!(!phone.vpn_up(), "the failed start took its VPN back");
        assert_eq!(phone.file("appop").as_deref(), Some("default"));

        // A refused profile starts no Appium and says why.
        let stale = command(
            "6",
            json!({"tunnel_id": "t2", "platform": "android", "app_package": "com.example.app",
                   "network_profile": "3G"}),
        );
        let refused = automation
            .clone()
            .start_with(&stale, Some(profiles), None)
            .await;
        let e = refused.error.unwrap();
        assert_eq!(e.code, "network_profile_failed");
        assert!(e.message.starts_with("lease_not_current"), "{}", e.message);
        crate::vpn_shaping::forget_device(udid);
    }

    /// A stand-in Appium that answers `/status` only through the test (it records the port it
    /// was told, and its pid), and a Hub whose tunnel endpoint the test accepts by hand, so a
    /// start can be held between its Appium being ready and its tunnel opening.
    #[cfg(unix)]
    struct FakeLab {
        dir: tempfile::TempDir,
        hub: tokio::net::TcpListener,
        hub_url: String,
    }

    #[cfg(unix)]
    impl FakeLab {
        async fn new() -> Self {
            Self::answering(true).await
        }

        /// `answer`: whether its Appiums ever answer `/status`.
        async fn answering(answer: bool) -> Self {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap();
            let script = dir.path().join("appium");
            // Called as `appium --address 127.0.0.1 --port N --base-path / ...`.
            std::fs::write(
                &script,
                "#!/bin/sh\nd=$(dirname \"$0\")\necho $$ >> \"$d/pids\"\necho \"$4\" >> \"$d/ports\"\nexec sleep 300\n",
            )
            .unwrap();
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
            // Answers 200 on every port an Appium of this lab was told to listen on.
            let ports = dir.path().join("ports");
            tokio::spawn(async move {
                if !answer {
                    return;
                }
                let mut bound = std::collections::HashSet::new();
                loop {
                    let text = std::fs::read_to_string(&ports).unwrap_or_default();
                    for port in text.lines().filter_map(|l| l.trim().parse::<u16>().ok()) {
                        if bound.contains(&port) {
                            continue;
                        }
                        // Another socket may still hold the port for a moment: try again.
                        let socket = tokio::net::TcpSocket::new_v4().unwrap();
                        socket.set_reuseaddr(true).unwrap();
                        let Ok(listener) = socket
                            .bind(([127, 0, 0, 1], port).into())
                            .and_then(|()| socket.listen(16))
                        else {
                            continue;
                        };
                        bound.insert(port);
                        tokio::spawn(async move {
                            use tokio::io::{AsyncReadExt, AsyncWriteExt};
                            while let Ok((mut stream, _)) = listener.accept().await {
                                let mut buf = [0u8; 1024];
                                let _ = stream.read(&mut buf).await;
                                let _ = stream
                                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                                    .await;
                            }
                        });
                    }
                    sleep(Duration::from_millis(20)).await;
                }
            });
            let hub = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let hub_url = format!("ws://{}/ws/nodes", hub.local_addr().unwrap());
            FakeLab { dir, hub, hub_url }
        }

        fn automation(&self) -> Automation {
            let automation = Automation::new(
                self.dir.path().join("appium").display().to_string(),
                Vec::new(),
                None,
                &self.hub_url,
                crate::tls::HubTls::plain(),
            );
            automation.set_identity("node", "secret");
            automation
        }

        fn pids(&self) -> Vec<u32> {
            std::fs::read_to_string(self.dir.path().join("pids"))
                .unwrap_or_default()
                .lines()
                .filter_map(|l| l.trim().parse().ok())
                .collect()
        }

        /// The next tunnel connection, its WebSocket handshake not yet answered: the start
        /// waiting on it has its Appium ready.
        async fn tunnel_arrives(&self) -> tokio::net::TcpStream {
            tokio::time::timeout(Duration::from_secs(20), self.hub.accept())
                .await
                .expect("no tunnel opened")
                .unwrap()
                .0
        }

        fn start(token: u64, tunnel: &str) -> Command {
            Command {
                command_id: format!("start-{tunnel}-{token}"),
                command_type: xenon_proto::CommandType::AutomationStart,
                device_udid: "dev".into(),
                fencing_token: token.to_string(),
                deadline: "2099-01-01T00:00:00Z".into(),
                params: object(json!({ "tunnel_id": tunnel, "platform": "android" })),
            }
        }

        /// A start naming the library build `app` (docs/adr/0060).
        fn start_with_app(token: u64, tunnel: &str, app: Value) -> Command {
            let mut start = Self::start(token, tunnel);
            start.params.insert("app".into(), app);
            start
        }

        /// The library's downloads, kept under the lab's directory.
        fn apps(&self) -> Arc<crate::apps::Apps> {
            Arc::new(
                crate::apps::Apps::new(
                    "/nonexistent/adb".into(),
                    "/nonexistent/ideviceinstaller".into(),
                    Vec::new(),
                    self.dir.path().join("apps"),
                    Arc::default(),
                    Arc::default(),
                )
                .unwrap(),
            )
        }

        fn session_apps(&self) -> std::path::PathBuf {
            self.dir.path().join("apps").join("session-apps")
        }
    }

    /// A start whose build cannot be fetched answers the fetch's own code and starts no Appium;
    /// a Node without the library's downloads refuses such a start.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_start_whose_app_cannot_be_fetched_answers_why_and_starts_no_appium() {
        use crate::apps::tests::{install_params, leftovers, serve_once, sha};
        let lab = FakeLab::new().await;
        let automation = Arc::new(lab.automation());
        let body = b"the apk".to_vec();
        let url = serve_once(body.clone(), 200).await;
        let wrong = FakeLab::start_with_app(5, "t1", install_params(&url, &body, &sha(b"other")));
        let result = automation
            .clone()
            .start_with(&wrong, None, Some(lab.apps()))
            .await;
        assert_eq!(result.error.unwrap().code, "checksum_mismatch");
        let right = FakeLab::start_with_app(5, "t2", install_params(&url, &body, &sha(&body)));
        let result = automation.clone().start_with(&right, None, None).await;
        assert_eq!(result.error.unwrap().code, "unsupported");
        assert!(lab.pids().is_empty(), "an Appium started without its app");
        assert_eq!(leftovers(&lab.session_apps()), 0);
        assert!(automation.running.lock().unwrap().pending.is_empty());
    }

    /// A stop (cleanup, the Hub's automation.stop) while the build downloads ends the start at
    /// once and removes what was written.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_stop_during_the_app_fetch_ends_the_start_and_removes_the_file() {
        use crate::apps::tests::{install_params, leftovers, serve_stalled, sha};
        let lab = FakeLab::new().await;
        let automation = Arc::new(lab.automation());
        let body = vec![1u8; 4096];
        let url = serve_stalled(body[..1024].to_vec(), body.len()).await;
        let start = tokio::spawn({
            let automation = automation.clone();
            let apps = lab.apps();
            let start = FakeLab::start_with_app(5, "t1", install_params(&url, &body, &sha(&body)));
            async move { automation.start_with(&start, None, Some(apps)).await }
        });
        let deadline = Instant::now() + Duration::from_secs(10);
        while leftovers(&lab.session_apps()) == 0 {
            assert!(Instant::now() < deadline, "the download never began");
            sleep(Duration::from_millis(20)).await;
        }
        automation.stop_device("dev").await;
        let result = tokio::time::timeout(Duration::from_secs(10), start)
            .await
            .expect("the fetch kept going after the stop")
            .unwrap();
        assert_eq!(result.error.unwrap().code, "automation_failed");
        assert_eq!(leftovers(&lab.session_apps()), 0, "the partial file stayed");
        assert!(lab.pids().is_empty());
    }

    /// A start that fetched its build and then failed (Appium would not start) removes it: no
    /// automation.stop follows a failed start.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_start_that_fetched_its_app_and_failed_removes_it() {
        use crate::apps::tests::{install_params, leftovers, serve_once, sha};
        let lab = FakeLab::new().await;
        let automation = Arc::new(Automation::new(
            "/nonexistent/appium".into(),
            Vec::new(),
            None,
            &lab.hub_url,
            crate::tls::HubTls::plain(),
        ));
        automation.set_identity("node", "secret");
        let body = b"the apk".to_vec();
        let url = serve_once(body.clone(), 200).await;
        let start = FakeLab::start_with_app(5, "t1", install_params(&url, &body, &sha(&body)));
        let result = automation
            .clone()
            .start_with(&start, None, Some(lab.apps()))
            .await;
        assert_eq!(result.error.unwrap().code, "automation_failed");
        assert_eq!(
            leftovers(&lab.session_apps()),
            0,
            "the build outlived the start"
        );
    }

    /// The lease ends while the start launches (after its fetch): the start is not admitted, and
    /// its build goes with its Appium.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_start_not_admitted_after_its_fetch_removes_its_app() {
        use crate::apps::tests::{install_params, leftovers, serve_once, sha};
        let lab = FakeLab::new().await;
        let book = Arc::new(Mutex::new(crate::leases::LeaseBook::default()));
        let mut grant = FakeLab::start(5, "t1");
        grant.command_type = xenon_proto::CommandType::LeaseGrant;
        book.lock().unwrap().apply(&grant);
        let automation = Arc::new(lab.automation().with_book(book.clone()));
        let body = b"the apk".to_vec();
        let url = serve_once(body.clone(), 200).await;
        let start = tokio::spawn({
            let automation = automation.clone();
            let apps = lab.apps();
            let start = FakeLab::start_with_app(5, "t1", install_params(&url, &body, &sha(&body)));
            async move { automation.start_with(&start, None, Some(apps)).await }
        });
        let tunnel = lab.tunnel_arrives().await;
        assert_eq!(leftovers(&lab.session_apps()), 1, "fetched before Appium");
        let mut end = FakeLab::start(5, "t1");
        end.command_type = xenon_proto::CommandType::LeaseEnd;
        book.lock().unwrap().apply(&end);
        let _socket = tokio_tungstenite::accept_async(tunnel).await;
        let result = tokio::time::timeout(Duration::from_secs(20), start)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            result.error.as_ref().map(|e| e.code.as_str()),
            Some("lease_not_current"),
            "{result:?}"
        );
        assert!(gone_within(lab.pids()[0], Duration::from_secs(10)).await);
        assert_eq!(
            leftovers(&lab.session_apps()),
            0,
            "the build outlived the start"
        );
    }

    /// A started session answers where its build is, keeps it while it runs (a reset may read
    /// it again) and removes it when it stops.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_started_session_answers_its_app_path_and_removes_the_file_when_it_stops() {
        use crate::apps::tests::{install_params, serve_once, sha};
        let lab = FakeLab::new().await;
        let automation = Arc::new(lab.automation());
        let body = b"PK the session's apk".to_vec();
        let url = serve_once(body.clone(), 200).await;
        let start = tokio::spawn({
            let automation = automation.clone();
            let apps = lab.apps();
            let start = FakeLab::start_with_app(5, "t1", install_params(&url, &body, &sha(&body)));
            async move { automation.start_with(&start, None, Some(apps)).await }
        });
        let tunnel = lab.tunnel_arrives().await;
        let _socket = tokio_tungstenite::accept_async(tunnel).await.unwrap();
        let result = start.await.unwrap();
        assert!(result.error.is_none(), "{result:?}");
        let path = result.result.unwrap()["app"]["path"]
            .as_str()
            .expect("the app's path")
            .to_string();
        assert!(path.ends_with(".apk"), "{path}");
        assert_eq!(std::fs::read(&path).unwrap(), body, "kept while it runs");
        automation.stop_device("dev").await;
        assert!(
            !std::path::Path::new(&path).exists(),
            "the build outlived its session"
        );
    }

    #[cfg(unix)]
    async fn gone_within(pid: u32, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        while crate::process_tree::test_support::alive(pid) {
            if Instant::now() > deadline {
                return false;
            }
            sleep(Duration::from_millis(20)).await;
        }
        true
    }

    /// A cleanup (or a disconnect) stops the device's sessions while a start is still launching:
    /// that start must give up and stop its Appium, never become a live session afterwards.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_start_in_flight_when_its_device_is_stopped_never_becomes_live() {
        let lab = FakeLab::new().await;
        let automation = Arc::new(lab.automation());
        let start = tokio::spawn({
            let automation = automation.clone();
            async move { automation.start(&FakeLab::start(5, "t1")).await }
        });
        let tunnel = lab.tunnel_arrives().await;
        assert_eq!(lab.pids().len(), 1);
        automation.stop_device("dev").await;
        // The Hub answers the tunnel only now.
        let _socket = tokio_tungstenite::accept_async(tunnel).await;
        let result = tokio::time::timeout(Duration::from_secs(20), start)
            .await
            .unwrap()
            .unwrap();
        assert!(
            result.error.is_some(),
            "a stopped start answered {result:?}"
        );
        assert!(!automation.runs_on("dev"), "the stopped start became live");
        assert!(
            gone_within(lab.pids()[0], Duration::from_secs(10)).await,
            "the stopped start's Appium kept running"
        );
    }

    /// A cleanup arriving while Appium is still coming up ends the wait at once: the start stops
    /// its Appium instead of waiting out Appium's 90 s start limit beside the cleanup.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_device_stop_ends_a_start_still_waiting_for_appium() {
        let lab = FakeLab::answering(false).await;
        let automation = Arc::new(lab.automation());
        let start = tokio::spawn({
            let automation = automation.clone();
            async move { automation.start(&FakeLab::start(5, "t1")).await }
        });
        let deadline = Instant::now() + Duration::from_secs(10);
        while lab.pids().is_empty() {
            assert!(Instant::now() < deadline, "Appium never started");
            sleep(Duration::from_millis(20)).await;
        }
        automation.stop_device("dev").await;
        let result = tokio::time::timeout(Duration::from_secs(15), start)
            .await
            .expect("the start kept waiting for Appium after the stop")
            .unwrap();
        assert_eq!(result.error.unwrap().code, "automation_failed");
        assert!(!automation.runs_on("dev"));
        assert!(gone_within(lab.pids()[0], Duration::from_secs(10)).await);
        // The tunnel id is free again once the start has given up.
        assert!(automation.running.lock().unwrap().pending.is_empty());
    }

    /// The lease ends (lease.end or a cleanup's fencing) while the start launches: Appium is
    /// stopped and the start refused, so no session runs under an ended lease.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_start_whose_lease_ended_while_it_launched_is_refused_and_stopped() {
        let lab = FakeLab::new().await;
        let book = Arc::new(Mutex::new(crate::leases::LeaseBook::default()));
        let mut grant = FakeLab::start(5, "t1");
        grant.command_type = xenon_proto::CommandType::LeaseGrant;
        book.lock().unwrap().apply(&grant);
        let automation = Arc::new(lab.automation().with_book(book.clone()));
        let start = tokio::spawn({
            let automation = automation.clone();
            async move { automation.start(&FakeLab::start(5, "t1")).await }
        });
        let tunnel = lab.tunnel_arrives().await;
        let mut end = FakeLab::start(5, "t1");
        end.command_type = xenon_proto::CommandType::LeaseEnd;
        book.lock().unwrap().apply(&end);
        let _socket = tokio_tungstenite::accept_async(tunnel).await;
        let result = tokio::time::timeout(Duration::from_secs(20), start)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            result.error.as_ref().map(|e| e.code.as_str()),
            Some("lease_not_current"),
            "{result:?}"
        );
        assert!(!automation.runs_on("dev"));
        assert!(gone_within(lab.pids()[0], Duration::from_secs(10)).await);
        // Refused before anything starts when the lease has already ended.
        let late = automation.clone().start(&FakeLab::start(5, "t2")).await;
        assert_eq!(late.error.unwrap().code, "lease_not_current");
        assert_eq!(
            lab.pids().len(),
            1,
            "no Appium for a start of an ended lease"
        );
    }

    /// A second start with a tunnel id already in use is refused and leaves the first session,
    /// its Appium and its entry alone.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_second_start_with_a_tunnel_id_in_use_is_refused() {
        let lab = FakeLab::new().await;
        let automation = Arc::new(lab.automation());
        let first = tokio::spawn({
            let automation = automation.clone();
            async move { automation.start(&FakeLab::start(5, "t1")).await }
        });
        let tunnel = lab.tunnel_arrives().await;
        let _socket = tokio_tungstenite::accept_async(tunnel).await.unwrap();
        let first = first.await.unwrap();
        assert!(first.error.is_none(), "{first:?}");
        let appium = lab.pids()[0];

        let again = tokio::time::timeout(
            Duration::from_secs(5),
            automation.clone().start(&FakeLab::start(5, "t1")),
        )
        .await
        .expect("the duplicate start launched a second Appium and waited on its tunnel");
        assert_eq!(again.error.unwrap().code, "invalid_params");
        assert_eq!(lab.pids().len(), 1, "no second Appium for a duplicate");
        assert!(automation.runs_on("dev"));
        assert!(crate::process_tree::test_support::alive(appium));
        automation.close_all().await;
        assert!(gone_within(appium, Duration::from_secs(10)).await);
    }
}
