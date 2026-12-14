//! The connection to the Hub: enroll or authenticate, report inventory, heartbeat, and answer
//! commands. Reconnects forever with jittered backoff.

use crate::adb;
use crate::apps::{Apps, DeviceLocks};
use crate::artifacts::Uploads;
use crate::automation::{Automation, EvidenceConfig};
use crate::capabilities::{self, Features};
use crate::cleanup::Cleaner;
use crate::clipboard::Clipboard;
use crate::config::Config;
use crate::device_config::DeviceConfig;
use crate::evidence::DeviceLogs;
use crate::health;
use crate::ios_device::Usb;
use crate::ios_location::{IosLocations, LocationSim};
use crate::leases::{LeaseBook, Verdict};
use crate::live_logs::{LiveLogs, LogClears};
use crate::net_tunnel::{self, Network};
use crate::network_profile::NetworkProfiles;
use crate::recording::{self, Recorder};
use crate::reinstall::HubBuilds;
use crate::screenshot::Screenshots;
use crate::state::State;
use crate::stream::Streams;
use crate::wda::WdaConfig;
use anyhow::{anyhow, bail, Result};
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, watch};
use tokio::time::{interval, sleep, timeout, MissedTickBehavior};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use tracing::{error, info, warn, Instrument};
use xenon_proto::{
    encode, parse_hub_message, Body, Command, CommandAck, CommandResult, CommandStatus,
    CommandType, HostPlatform, HubErrorCode, NodeHealth, NodeHeartbeat, NodeHello, NodeInventory,
    Platform, ReportedDevice,
};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
type Sink = futures_util::stream::SplitSink<Socket, WsMessage>;

const MIN_BACKOFF: Duration = Duration::from_millis(500);
const MAX_BACKOFF: Duration = Duration::from_secs(30);

pub struct Agent {
    config: Config,
    state: State,
    inventory: watch::Receiver<Vec<ReportedDevice>>,
    book: Arc<Mutex<LeaseBook>>,
    streams: Arc<Streams>,
    automation: Arc<Automation>,
    cleaner: Arc<Cleaner>,
    uploads: Arc<Uploads>,
    /// Builds from the Hub's app library, for cleanup's reinstall of iOS apps.
    builds: Arc<HubBuilds>,
    recorder: Arc<Recorder>,
    /// A real iPhone's screen capture held for each lease (`ios_hold.rs`).
    holder: Arc<crate::ios_hold::Holder>,
    screenshots: Arc<Screenshots>,
    apps: Arc<Apps>,
    configure: Arc<DeviceConfig>,
    locks: Arc<DeviceLocks>,
    /// Held per simulator while its grant boots it and records its baseline and settings,
    /// which an Appium session start and a cleanup wait for (docs/adr/0039).
    settling: Arc<DeviceLocks>,
    features: Features,
    /// The newest health sample (docs/adr/0023), sent on the heartbeat after it is taken.
    health: watch::Receiver<Option<Arc<NodeHealth>>>,
    network: Arc<Network>,
    /// Live device logs (docs/adr/0029).
    live_logs: Arc<LiveLogs>,
    clipboard: Arc<Clipboard>,
    /// Network profiles (docs/adr/0032).
    profiles: Arc<NetworkProfiles>,
    /// This Node's network capture CA (docs/adr/0034); None when it could not be made.
    capture_ca: Option<Arc<crate::capture::CaptureCa>>,
    /// iPhone capture (`ios_listener`): refreshed with the heartbeat, so a phone set up while the
    /// Node runs is taken in. None when it is off.
    ios_capture: Option<Arc<crate::ios_listener::Served>>,
}

/// The newest health sample, if this connection has not sent it yet.
fn fresh_sample(
    health: &watch::Receiver<Option<Arc<NodeHealth>>>,
    sent: &mut Option<String>,
) -> Option<NodeHealth> {
    let newest = health.borrow().clone()?;
    if sent.as_deref() == Some(newest.sampled_at.as_str()) {
        return None;
    }
    *sent = Some(newest.sampled_at.clone());
    Some((*newest).clone())
}

/// Why a connection ended, and whether retrying can help.
enum Ended {
    Retry(anyhow::Error),
    /// The Hub will never accept this Node as configured.
    Fatal(anyhow::Error),
}

impl Agent {
    pub fn new(
        config: Config,
        state: State,
        inventory: watch::Receiver<Vec<ReportedDevice>>,
    ) -> Result<Self> {
        let book = Arc::new(Mutex::new(LeaseBook::new(state.newest_tokens.clone())));
        let uploads = Arc::new(Uploads::new()?);
        let network = Arc::new(
            Network::new(
                config.adb.clone(),
                Network::records_path(&config.state_path),
                config.net_proxy_device_port,
            )
            .with_user_ca_records(crate::android_capture::records_path(&config.state_path)),
        );
        // The capture CA is made once and kept beside the state (docs/adr/0034); without it, no
        // session is captured, and capturing sessions are refused.
        let capture_ca = match crate::capture::CaptureCa::load_or_create(&config.state_path) {
            Ok(ca) => Some(ca),
            Err(e) => {
                warn!(error = %e, "network capture is off: no capture CA");
                None
            }
        };
        let capture_client = match crate::capture::client_config(&[]) {
            Ok(c) => Some(c),
            Err(e) => {
                warn!(error = %e, "network capture is off: no upstream TLS");
                None
            }
        };
        // Grant clears of the log buffer, shared by live logs and the session device logs.
        let log_clears: Arc<LogClears> = Arc::default();
        let mut automation = Automation::new(
            config.appium.clone(),
            config.appium_args.clone(),
            config.ios_wda_xctestrun.clone().map(|xctestrun| WdaConfig {
                xctestrun,
                iproxy: config.iproxy.clone(),
            }),
            &config.hub_url,
            config.tls.clone(),
        )
        // Failure screenshots and device logs of Appium sessions (docs/adr/0026).
        .with_evidence(EvidenceConfig {
            adb: config.adb.clone(),
            uploads: uploads.clone(),
            logs: DeviceLogs::from_env(&config.adb, &config.state_path)
                .with_clears(log_clears.clone()),
        })
        .with_network(network.clone())
        .with_book(book.clone());
        let mut ios_capture = None;
        if let (Some(ca), Some(client)) = (capture_ca.clone(), capture_client) {
            let ca_sha256 = crate::ios_proxy::ca_sha256(&ca);
            automation = automation.with_capture(ca, client);
            // iPhones are captured through their own proxy ports, set up once (ios_proxy.rs).
            // Off without a configuration. A malformed XENON_IOS_CAPTURE_* has already stopped
            // the Node at config parse; a failure to serve here (no name, the PAC port taken)
            // leaves iPhones uncapturable and the rest of the Node running.
            if let Some(ios) = config.ios_proxy.clone() {
                match crate::ios_proxy::proxy_host() {
                    None => warn!("iOS capture is off: this machine has no name phones can reach"),
                    Some(host) => {
                        match crate::ios_listener::serve(
                            ios,
                            &config.state_path,
                            host,
                            &ca_sha256,
                            Utc::now(),
                        ) {
                            // The PAC server runs as long as the Agent.
                            Ok(served) => {
                                automation = automation.with_ios_capture(
                                    served.proxies.clone(),
                                    served.registry.clone(),
                                );
                                ios_capture = Some(Arc::new(served));
                            }
                            Err(e) => warn!("iOS capture is off: {e:#}"),
                        }
                    }
                }
            }
        }
        let automation = Arc::new(automation);
        // One held connection per iPhone with a simulated location, shared so cleanup can end it.
        let locations: Arc<dyn LocationSim> = Arc::new(IosLocations::default());
        let builds = Arc::new(HubBuilds::new(
            config.state_path.with_extension("reinstall"),
        )?);
        let cleaner = Arc::new(
            Cleaner::new(
                config.adb.clone(),
                config.ideviceinstaller.clone(),
                config.cleanup_keep.clone(),
                Cleaner::baseline_path(&config.state_path),
            )
            .with_locations(locations.clone())
            .with_builds(builds.clone()),
        );
        let streams = Arc::new(
            Streams::new(&config, book.clone(), inventory.clone()).with_pastes(cleaner.pastes()),
        );
        let recorder = Arc::new(Recorder::new(&config, uploads.clone(), inventory.clone()));
        let holder = Arc::new(crate::ios_hold::Holder::new(
            config.ios_capture_app.clone(),
            config.ios_hold_capture,
            inventory.clone(),
        ));
        let screenshots = Arc::new(Screenshots::new(config.adb.clone(), uploads.clone()));
        let features = Features::from_config(&config);
        let health = health::spawn(
            config.adb.clone(),
            config.state_path.clone(),
            inventory.clone(),
            health::interval_from_env(),
        );
        let locks: Arc<DeviceLocks> = Arc::default();
        let apps = Arc::new(
            Apps::new(
                config.adb.clone(),
                config.ideviceinstaller.clone(),
                config.cleanup_keep.clone(),
                config.state_path.with_extension("apps"),
                book.clone(),
                locks.clone(),
            )?
            .with_simulator_installs(crate::sim_install::installs_enabled())
            .with_baseline({
                let cleaner = cleaner.clone();
                Arc::new(move |udid: &str| cleaner.baseline(udid))
            }),
        );
        // What a Node that stopped mid-session left of its sessions' builds.
        apps.clear_session_apps();
        let configure = Arc::new(
            DeviceConfig::new(
                config.adb.clone(),
                config.android_settings_apk.clone(),
                features,
                book.clone(),
                locks.clone(),
                Box::new(Usb),
                locations,
            )
            .with_settings_store(cleaner.settings_store())
            .with_screen_locks(cleaner.screen_locks()),
        );
        let live_logs = Arc::new(
            LiveLogs::new(&config.adb, &config.hub_url, config.tls.clone()).with_clears(log_clears),
        );
        let clipboard = Arc::new(Clipboard::new(
            config.adb.clone(),
            config.android_settings_apk.clone(),
            locks.clone(),
        ));
        let profiles = Arc::new(NetworkProfiles::new(
            config.adb.clone(),
            book.clone(),
            locks.clone(),
            cleaner.clone(),
            &config.state_path,
        ));
        Ok(Agent {
            config,
            state,
            inventory,
            book,
            streams,
            automation,
            cleaner,
            uploads,
            builds,
            recorder,
            holder,
            screenshots,
            apps,
            configure,
            locks,
            settling: Arc::default(),
            features,
            health,
            network,
            live_logs,
            clipboard,
            profiles,
            capture_ca,
            ios_capture,
        })
    }

    /// Phone network changes of private-network tunnels (ADR-0025).
    pub fn network(&self) -> Arc<Network> {
        self.network.clone()
    }

    /// Handles for stopping streams and Appium sessions from outside the connection loop.
    pub fn streams(&self) -> Arc<Streams> {
        self.streams.clone()
    }

    pub fn automation(&self) -> Arc<Automation> {
        self.automation.clone()
    }

    /// Artifact uploads through this agent's Hub connection (docs/adr/0012).
    pub fn uploads(&self) -> Arc<Uploads> {
        self.uploads.clone()
    }

    /// Session recordings (docs/adr/0018), for stopping them when the Node stops.
    pub fn recorder(&self) -> Arc<Recorder> {
        self.recorder.clone()
    }

    pub async fn run(mut self) -> Result<()> {
        let mut backoff = MIN_BACKOFF;
        loop {
            let started = Instant::now();
            let ended = self.session().await;
            // The Hub forgets streams with the connection; do not leave scrcpy running.
            self.streams.close_all();
            self.live_logs.close_all();
            self.automation.close_all().await;
            // Uploads waiting on the Hub fail over to the next connection.
            self.uploads.detach();
            self.builds.detach();
            match ended {
                Ended::Fatal(e) => return Err(e),
                Ended::Retry(e) => warn!(error = %e, "disconnected from Hub"),
            }
            // A connection that lasted a while was healthy: start the backoff over.
            if started.elapsed() > Duration::from_secs(60) {
                backoff = MIN_BACKOFF;
            }
            let wait = jitter(backoff);
            info!(retry_in_ms = wait.as_millis() as u64, "reconnecting");
            sleep(wait).await;
            backoff = (backoff * 2).min(MAX_BACKOFF);
        }
    }

    async fn session(&mut self) -> Ended {
        let using_credential = self.state.credential.is_some();
        let (socket, _) = match self.config.tls.connect(self.config.hub_url.as_str()).await {
            Ok(connected) => connected,
            Err(e) => return Ended::Retry(anyhow!("cannot reach {}: {e}", self.config.hub_url)),
        };
        let (mut sink, mut stream) = socket.split();
        let mut seq = 0u64;

        let hello = NodeHello {
            name: self.config.name.clone(),
            node_id: self.state.node_id.clone().filter(|_| using_credential),
            credential: self.state.credential.clone(),
            enrollment_token: if using_credential {
                None
            } else {
                self.config.enrollment_token.clone()
            },
            agent_version: crate::VERSION.to_string(),
            host_platform: HostPlatform::current(),
            supported_commands: Some(
                CommandType::ALL
                    .iter()
                    .map(|c| c.wire_name().to_string())
                    .chain([
                        recording::CAPABILITY.to_string(),
                        net_tunnel::CAPABILITY.to_string(),
                        crate::metrics::CAPABILITY.to_string(),
                        crate::network_profile::AT_START.to_string(),
                        crate::network_profile::LOSS.to_string(),
                        crate::stream::KEYFRAME_CAPABILITY.to_string(),
                        crate::apps::SESSION_APP.to_string(),
                    ])
                    .collect(),
            ),
            capture_ca_pem: self.capture_ca.as_ref().map(|ca| ca.cert_pem.clone()),
        };
        if hello.credential.is_none() && hello.enrollment_token.is_none() {
            return Ended::Fatal(anyhow!(
                "no stored credential in {} and XENON_ENROLLMENT_TOKEN is not set",
                self.config.state_path.display()
            ));
        }
        if let Err(e) = send(&mut sink, &mut seq, Body::NodeHello(hello)).await {
            return Ended::Retry(e);
        }

        let welcome = match timeout(Duration::from_secs(10), async {
            while let Some(frame) = stream.next().await {
                if let WsMessage::Text(text) = frame? {
                    match parse_hub_message(&text)?.body {
                        Body::HubWelcome(welcome) => return Ok(Ok(welcome)),
                        Body::HubError(refusal) => return Ok(Err(refusal)),
                        _ => {}
                    }
                }
            }
            Err(anyhow!(
                "Hub closed the connection before welcoming this Node"
            ))
        })
        .await
        {
            Err(_) => return Ended::Retry(anyhow!("no reply to node.hello within 10s")),
            Ok(Err(e)) => return Ended::Retry(e),
            Ok(Ok(Err(refusal))) => {
                if refusal.code == HubErrorCode::Unauthorized {
                    if using_credential && self.config.enrollment_token.is_some() {
                        // Credential revoked or Hub database reset: enroll again next time.
                        warn!(
                            "stored credential rejected; will re-enroll with the enrollment token"
                        );
                        self.state.forget_credential();
                        let _ = self.state.save();
                        return Ended::Retry(anyhow!("credential rejected"));
                    }
                    if !using_credential {
                        // Organisation tokens are single-use: retrying the same one cannot help.
                        return Ended::Fatal(anyhow!(
                            "Hub refused the enrollment: {}; issue a new enrollment token for \
                             this Node's organisation and set XENON_ENROLLMENT_TOKEN",
                            refusal.message
                        ));
                    }
                    return Ended::Fatal(anyhow!("Hub refused this Node: {}", refusal.message));
                }
                return Ended::Retry(anyhow!(
                    "Hub refused: {:?} {}",
                    refusal.code,
                    refusal.message
                ));
            }
            Ok(Ok(Ok(welcome))) => welcome,
        };

        // The media channel authenticates with whichever credential is now current.
        if let Some(credential) = welcome
            .credential
            .as_ref()
            .or(self.state.credential.as_ref())
        {
            self.streams.set_identity(&welcome.node_id, credential);
            self.live_logs.set_identity(&welcome.node_id, credential);
            self.automation.set_identity(&welcome.node_id, credential);
        }
        if let Some(credential) = welcome.credential.clone() {
            self.state.node_id = Some(welcome.node_id.clone());
            self.state.credential = Some(credential);
            if let Err(e) = self.state.save() {
                return Ended::Fatal(e.context("could not store the credential the Hub issued"));
            }
            info!(node_id = welcome.node_id, state = %self.config.state_path.display(), "enrolled with Hub");
        } else {
            info!(node_id = welcome.node_id, "connected to Hub");
        }

        match self
            .serve(
                &mut sink,
                &mut stream,
                &mut seq,
                welcome.heartbeat_interval_ms,
            )
            .await
        {
            Ok(()) => Ended::Retry(anyhow!("connection closed")),
            Err(e) => Ended::Retry(e),
        }
    }

    async fn serve(
        &mut self,
        sink: &mut Sink,
        stream: &mut futures_util::stream::SplitStream<Socket>,
        seq: &mut u64,
        heartbeat_ms: u64,
    ) -> Result<()> {
        // Phones newly offered for iOS capture, or no longer (`ios_proxy::is_set_up`): watched
        // from before the first inventory, so no change falls between.
        let mut ios_offer = crate::ios_proxy::changes();
        ios_offer.borrow_and_update();
        if let Some(ios) = &self.ios_capture {
            ios.refresh();
        }
        let devices =
            capabilities::stamp(self.inventory.borrow_and_update().clone(), self.features);
        send(sink, seq, Body::NodeInventory(NodeInventory { devices })).await?;

        let (results_tx, mut results_rx) = mpsc::channel::<CommandResult>(64);
        // Artifact upload requests and completions, from Uploads, to send in order with the rest.
        let (outgoing_tx, mut outgoing_rx) = mpsc::channel::<Body>(32);
        self.uploads.attach(outgoing_tx.clone());
        self.builds.attach(outgoing_tx);
        // Recordings finished while the Hub was away, or before a restart.
        let recorder = self.recorder.clone();
        tokio::spawn(async move { recorder.upload_pending().await });
        let mut heartbeat = interval(Duration::from_millis(heartbeat_ms.max(100)));
        heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);
        heartbeat.tick().await; // the first tick is immediate
                                // The sample last sent on this connection: a new Hub connection gets the newest again.
        let mut sent_sample: Option<String> = None;
        loop {
            tokio::select! {
                _ = heartbeat.tick() => {
                    // A phone set up (or set up again) by the setup command while the Node runs.
                    if let Some(ios) = &self.ios_capture {
                        ios.refresh();
                    }
                    let health = fresh_sample(&self.health, &mut sent_sample);
                    send(sink, seq, Body::NodeHeartbeat(NodeHeartbeat { health })).await?
                }
                changed = self.inventory.changed() => {
                    changed.map_err(|_| anyhow!("device discovery stopped"))?;
                    let devices = capabilities::stamp(self.inventory.borrow_and_update().clone(), self.features);
                    info!(devices = devices.len(), ready = devices.iter().filter(|d| d.ready).count(), "inventory changed");
                    send(sink, seq, Body::NodeInventory(NodeInventory { devices })).await?;
                }
                Ok(()) = ios_offer.changed() => {
                    ios_offer.borrow_and_update();
                    let devices = capabilities::stamp(self.inventory.borrow().clone(), self.features);
                    send(sink, seq, Body::NodeInventory(NodeInventory { devices })).await?;
                }
                Some(result) = results_rx.recv() => {
                    send(sink, seq, Body::CommandResult(result)).await?;
                }
                Some(body) = outgoing_rx.recv() => send(sink, seq, body).await?,
                frame = stream.next() => match frame {
                    None => return Ok(()),
                    Some(Err(e)) => return Err(e.into()),
                    Some(Ok(WsMessage::Close(_))) => return Ok(()),
                    Some(Ok(WsMessage::Text(text))) => match parse_hub_message(&text) {
                        Ok(message) => match message.body {
                            Body::Command(command) => self.on_command(sink, seq, command, &results_tx).await?,
                            Body::HubError(refusal) => bail!("Hub closed the session: {}", refusal.message),
                            Body::HubArtifact(answer) => self.uploads.deliver(answer),
                            Body::HubAppReinstall(answer) => self.builds.deliver(answer),
                            _ => {}
                        },
                        Err(e) => warn!(error = %e, "ignoring a message the Node does not understand"),
                    },
                    Some(Ok(_)) => {}
                },
            }
        }
    }

    async fn on_command(
        &mut self,
        sink: &mut Sink,
        seq: &mut u64,
        command: Command,
        results: &mpsc::Sender<CommandResult>,
    ) -> Result<()> {
        let device = self
            .inventory
            .borrow()
            .iter()
            .find(|d| d.udid == command.device_udid)
            .cloned();
        let attached = device.as_ref().is_some_and(|d| d.ready);
        let platform = device.map(|d| d.platform);
        let verdict = self
            .book
            .lock()
            .unwrap()
            .check(&command, Utc::now(), attached);
        let ack = |accepted: bool, reason: Option<&str>| {
            Body::CommandAck(CommandAck {
                command_id: command.command_id.clone(),
                accepted,
                reason: reason.map(String::from),
            })
        };
        match verdict {
            Verdict::Replay(result) => {
                send(sink, seq, ack(true, None)).await?;
                send(sink, seq, Body::CommandResult(result)).await?;
            }
            Verdict::Refuse(reason) => {
                warn!(command = ?command.command_type, device = command.device_udid, reason, "refused command");
                send(sink, seq, ack(false, Some(reason))).await?;
            }
            Verdict::InProgress => {
                // A copy re-sent while the first still runs (a retry after a reconnect, whose
                // first result went to the old connection): accepted, and answered with the
                // first run's result on this connection, never run twice.
                send(sink, seq, ack(true, None)).await?;
                tokio::spawn(answer_when_finished(
                    self.book.clone(),
                    command.command_id.clone(),
                    results.clone(),
                ));
            }
            Verdict::Run => {
                // Persisted before acknowledging, under the book's lock: a grant whose token
                // could not be stored is refused and never becomes the current lease.
                let state = &mut self.state;
                let persisted = {
                    let mut book = self.book.lock().unwrap();
                    let persisted = book.apply_persisted(&command, |tokens| {
                        state.newest_tokens = tokens.iter().map(|(k, v)| (k.clone(), *v)).collect();
                        state.save()
                    });
                    if persisted.is_ok() {
                        book.begin(&command.command_id);
                    }
                    persisted
                };
                if let Err(e) = persisted {
                    error!(error = %e, "could not persist fencing state; refusing command");
                    send(sink, seq, ack(false, Some("node_storage_error"))).await?;
                    return Ok(());
                }
                // Ends the run's mark however the handler ends (an early return, a panic).
                let running = RunningMark {
                    book: self.book.clone(),
                    command_id: command.command_id.clone(),
                };
                send(sink, seq, ack(true, None)).await?;
                let adb_path = self.config.adb.clone();
                let book = self.book.clone();
                let results = results.clone();
                let streams = self.streams.clone();
                let automation = self.automation.clone();
                let cleaner = self.cleaner.clone();
                let apps = self.apps.clone();
                let configure = self.configure.clone();
                let locks = self.locks.clone();
                let settling = self.settling.clone();
                let recorder = self.recorder.clone();
                let holder = self.holder.clone();
                let screenshots = self.screenshots.clone();
                let features = self.features;
                let live_logs = self.live_logs.clone();
                let clipboard = self.clipboard.clone();
                let profiles = self.profiles.clone();
                // A lease's live logs end with it: the next lease's lines must never reach the
                // viewer of the one before.
                let (udid, token) = (command.device_udid.clone(), command.fencing_token());
                match command.command_type {
                    CommandType::LeaseGrant => live_logs.close_leases(&udid, token, false),
                    CommandType::LeaseEnd | CommandType::DeviceCleanup => {
                        live_logs.close_leases(&udid, token, true)
                    }
                    _ => {}
                }
                // A cleanup is traced (docs/adr/0040); no context comes with it.
                let span = if command.command_type == CommandType::DeviceCleanup {
                    crate::telemetry::cleanup(&command.device_udid)
                } else {
                    tracing::Span::none()
                };
                tokio::spawn(
                    async move {
                        let _running = running;
                        // What the device cannot do is refused here, from the same table the Hub was
                        // given (docs/adr/0019), before any handler touches the device.
                        let name = command.command_type.wire_name();
                        let refused = platform.filter(|p| {
                            capabilities::is_capability(name)
                                && !capabilities::supports_on(*p, &udid, features, name)
                        });
                        if refused.is_some() {
                            let result = CommandResult::error(
                                &command.command_id,
                                "unsupported",
                                format!("this Node does not support {name} on this device"),
                            );
                            book.lock().unwrap().remember(result.clone());
                            let _ = results.send(result).await;
                            return;
                        }
                        let result = match command.command_type {
                            CommandType::StreamOpen => streams.open(&command).await,
                            CommandType::StreamClose => streams.close(&command),
                            CommandType::AutomationStart => {
                                let start = automation.clone().start_with(
                                    &command,
                                    Some(profiles.clone()),
                                    Some(apps.clone()),
                                );
                                start_after_grant(
                                    automation.starting(),
                                    &settling,
                                    &command.device_udid,
                                    start,
                                )
                                .await
                            }
                            CommandType::AutomationStop => {
                                let (result, ended) = automation.stop(&command).await;
                                // The session's shaping VPN ends with it (ADR-0049). The device is
                                // taken before the answer, so the next session's start, which
                                // shapes before Appium, waits for the teardown; the teardown
                                // runs after it (cleanup after it finds it done). Only for a
                                // stop that ended a session: a duplicate or late one would
                                // otherwise take down the next session's VPN.
                                if ended {
                                    profiles.end_session(&command.device_udid).await;
                                }
                                result
                            }
                            CommandType::AppInstall
                            | CommandType::AppUninstall
                            | CommandType::AppLaunch
                            | CommandType::AppTerminate => {
                                // installation_proxy is refused while a capture re-enumerates
                                // the iPhone (`ios_usb.rs`).
                                crate::ios_usb::wait_settled(&command.device_udid).await;
                                // On a simulator, only once its grant has listed the apps: an install
                                // before that would be counted as the farm's and survive cleanup.
                                if settled(&settling, &command.device_udid).await {
                                    apps.run(&command, platform).await
                                } else if command.command_type == CommandType::AppInstall {
                                    CommandResult::error(
                                    &command.command_id,
                                    "device_busy",
                                    "the simulator's grant is still listing its apps; try again",
                                )
                                } else {
                                    apps.run(&command, platform).await
                                }
                            }
                            CommandType::DeviceConfigure => {
                                let udid = command.device_udid.clone();
                                crate::ios_usb::wait_settled(&udid).await;
                                // Asked once configure holds the device's lock (docs/adr/0039).
                                let busy = {
                                    let (streams, udid) = (streams.clone(), udid.clone());
                                    move || {
                                        automation.runs_or_starts_on(&udid)
                                            || streams.ios_runner(&udid).is_some()
                                    }
                                };
                                // iPhone rotation goes through the stream's input runner; held
                                // only once configure has the lock.
                                let runner = move || {
                                    streams
                                        .ios_runner(&udid)
                                        .map(|r| r as std::sync::Arc<dyn crate::cleanup::Runner>)
                                };
                                configure.run(&command, platform, &busy, &runner).await
                            }
                            // No device lock: a screenshot changes nothing on the device.
                            CommandType::DeviceScreenshot => {
                                let runner = streams.ios_runner(&command.device_udid);
                                let wda = automation.wda_port(&command.device_udid);
                                screenshots.run(&command, platform, runner, wda).await
                            }
                            CommandType::DeviceLogsOpen => live_logs.open(&command, platform).await,
                            CommandType::DeviceLogsClose => live_logs.close(&command),
                            CommandType::DeviceClipboard => {
                                // A capture starting or stopping cuts an iPhone's connections.
                                crate::ios_usb::wait_settled(&command.device_udid).await;
                                let busy = automation.runs_on(&command.device_udid);
                                clipboard.run(&command, platform, busy).await
                            }
                            CommandType::DeviceNetwork => profiles.run(&command, platform).await,
                            CommandType::NetworkCapture => {
                                let id = &command.command_id;
                                let udid = &command.device_udid;
                                if !book
                                    .lock()
                                    .unwrap()
                                    .allows_input(udid, command.fencing_token())
                                {
                                    CommandResult::error(
                                        id,
                                        "lease_not_current",
                                        "the lease has ended",
                                    )
                                } else {
                                    match automation.capture_of(udid) {
                                        None => CommandResult::error(
                                            id,
                                            "not_capturing",
                                            "no network capture runs on this device",
                                        ),
                                        // Answers fit inside one Hub message (ADR-0034).
                                        Some(capture) => match crate::capture::run_action(
                                            &capture,
                                            &command.params,
                                            crate::capture::ANSWER_BUDGET,
                                        ) {
                                            Ok(value) => {
                                                let mut result = serde_json::Map::new();
                                                result.insert("value".into(), value);
                                                CommandResult::ok(id, result)
                                            }
                                            Err(e) => CommandResult::error(
                                                id,
                                                "invalid_params",
                                                format!("{e:#}"),
                                            ),
                                        },
                                    }
                                }
                            }
                            CommandType::DeviceCleanup => {
                                // After any app command of the ended lease, so what it installed is
                                // listed and removed (see apps.rs).
                                // The recording ends first: it must not show the device being wiped.
                                recorder.stop(&command.device_udid, None, "cleanup").await;
                                // The end of an iPhone's capture re-enumerates it twice, seconds
                                // later; cleanup and the next lease wait that out (`ios_usb.rs`).
                                crate::ios_usb::wait_settled(&command.device_udid).await;
                                // Not while a simulator's grant is still listing its apps.
                                wait_settled(&settling, &command.device_udid).await;
                                let _device = locks.lock(&command.device_udid).await;
                                let stopped = automation.stop_device(&command.device_udid).await;
                                // An iPhone's held capture stays open through the cleanup's work
                                // and closes only after it (`ios_hold.rs`): its close re-enumerates
                                // the phone, and while it is held a viewer closing meanwhile is not
                                // the last capture, so nothing re-enumerates under the work. The
                                // ended session's crash reports are read before the work, and the
                                // phone settles after the close, before the cleanup is answered,
                                // so the next lease starts on a phone that stays put.
                                let work = async {
                                    let runners = streams.cleanup_runners(&command.device_udid);
                                    // The agent's shaping VPN (ADR-0049) and an emulator's
                                    // throttling first (docs/adr/0032); the radios come back with
                                    // the settings. A shape not put back fails the cleanup.
                                    match profiles.restore(&command.device_udid).await {
                                        Ok(Some(shape)) => {
                                            info!(
                                                device = command.device_udid,
                                                shape, "network shape restored"
                                            )
                                        }
                                        Ok(None) => {}
                                        Err(e) => {
                                            return Err(CommandResult::error(
                                                &command.command_id,
                                                "cleanup_failed",
                                                format!("putting back the device's network: {e:#}"),
                                            ));
                                        }
                                    }
                                    Ok(cleaner.run(&command, platform, stopped, runners).await)
                                };
                                let outcome = holder
                                    .clean_while_held(
                                        &command.device_udid,
                                        &crate::evidence::CRASH_READS,
                                        crate::evidence::CRASH_READ_WAIT,
                                        work,
                                    )
                                    .await;
                                crate::ios_usb::wait_settled(&command.device_udid).await;
                                match outcome {
                                    Ok(result) => result,
                                    Err(result) => {
                                        return {
                                            crate::telemetry::set_error(
                                                &tracing::Span::current(),
                                                "cleanup_failed",
                                            );
                                            book.lock().unwrap().remember(result.clone());
                                            let _ = results.send(result).await;
                                        };
                                    }
                                }
                            }
                            CommandType::LeaseGrant => {
                                // Held from before the grant is answered until the baseline is
                                // listed, so no app command of this lease can install first and have
                                // its app counted as the farm's.
                                let device = locks.lock(&command.device_udid).await;
                                // A simulator's grant work is waited for by session starts and
                                // cleanup instead of holding the device through a cold boot.
                                let simulator =
                                    crate::simulator::is_simulator(&command.device_udid);
                                let settled = if simulator {
                                    Some(settling.lock(&command.device_udid).await)
                                } else {
                                    None
                                };
                                // A recording of an earlier lease must not run into this one.
                                recorder
                                    .stop(&command.device_udid, None, "a newer lease")
                                    .await;
                                let result = execute(&adb_path, platform, &command).await;
                                if result.status == CommandStatus::Ok {
                                    // Before the recording, which joins it, and before the grant
                                    // is answered, so the session start waits for the phone to
                                    // come back from it (`ios_hold.rs`).
                                    if let Some(lease_id) =
                                        command.params.get("lease_id").and_then(|v| v.as_str())
                                    {
                                        holder.open(&command.device_udid, lease_id).await;
                                    }
                                    recorder.start(&command).await;
                                    // An iPhone's clipboard is emptied for the new lease
                                    // (docs/adr/0029). Its place in line is taken before the grant
                                    // is answered, so a read waits for it; emptied once the phone
                                    // stays put.
                                    if platform == Some(Platform::Ios)
                                        && !simulator
                                        && capabilities::supports_on(
                                            Platform::Ios,
                                            &command.device_udid,
                                            features,
                                            capabilities::CLIPBOARD,
                                        )
                                    {
                                        let udid = command.device_udid.clone();
                                        let token = command.fencing_token();
                                        let emptying = clipboard.begin_grant(&udid).await;
                                        let clipboard = clipboard.clone();
                                        tokio::spawn(async move {
                                            crate::ios_usb::wait_settled(&udid).await;
                                            clipboard.clear_for_grant(&udid, token, emptying).await;
                                        });
                                    }
                                    // Off the reply path: listing apps can be slow (an iPhone with a
                                    // live capture), and the Hub is waiting for this grant.
                                    let udid = command.device_udid.clone();
                                    let token = command.fencing_token();
                                    let live_logs = live_logs.clone();
                                    // Marked before the grant is answered: the lease's session
                                    // device log waits for this clear before it starts reading.
                                    let clearing = live_logs.begin_clear(&udid);
                                    tokio::spawn(async move {
                                        // A simulator is not held: what installs on it (an Appium
                                        // session, app.install) waits for `settled`, and a
                                        // configure records what it changes itself.
                                        let device = (!simulator).then_some(device);
                                        // First: a live view opened meanwhile starts from now.
                                        live_logs
                                            .clear_for_grant(platform, &udid, token, clearing)
                                            .await;
                                        // The grant's capture re-enumerates an iPhone moments
                                        // from now; listing its apps across that fails.
                                        crate::ios_usb::wait_settled(&udid).await;
                                        cleaner.remember_baseline(platform, &udid).await;
                                        cleaner.remember_settings(platform, &udid).await;
                                        drop(device);
                                        drop(settled);
                                    });
                                }
                                result
                            }
                            // Mid-lease recording (docs/adr/0048), fenced like input: a start that
                            // runs after its lease ended must not record the cleanup or the next one.
                            CommandType::RecordingStart => {
                                warn_mid_session_capture(
                                    platform,
                                    &command.device_udid,
                                    automation.runs_on(&command.device_udid),
                                    "start",
                                );
                                let token = command.fencing_token();
                                let current = || {
                                    book.lock()
                                        .unwrap()
                                        .allows_input(&command.device_udid, token)
                                };
                                match recorder.start_on_demand(&command, current).await {
                                    Ok(started) => CommandResult::ok(
                                        &command.command_id,
                                        object(json!({ "state": match started {
                                        recording::Started::Started => "started",
                                        recording::Started::AlreadyRecording => "already_recording",
                                    } })),
                                    ),
                                    Err((code, message)) => {
                                        CommandResult::error(&command.command_id, code, message)
                                    }
                                }
                            }
                            CommandType::RecordingStop => {
                                let id = &command.command_id;
                                let lease_id =
                                    command.params.get("lease_id").and_then(|v| v.as_str());
                                if !book
                                    .lock()
                                    .unwrap()
                                    .allows_input(&command.device_udid, command.fencing_token())
                                {
                                    CommandResult::error(
                                        id,
                                        "lease_not_current",
                                        "the lease has ended",
                                    )
                                } else if let Some(lease_id) = lease_id {
                                    warn_mid_session_capture(
                                        platform,
                                        &command.device_udid,
                                        automation.runs_on(&command.device_udid),
                                        "stop",
                                    );
                                    let stopped = recorder
                                        .stop(
                                            &command.device_udid,
                                            Some(lease_id),
                                            "stopped on request",
                                        )
                                        .await;
                                    let state = if stopped { "stopped" } else { "not_recording" };
                                    CommandResult::ok(id, object(json!({ "state": state })))
                                } else {
                                    CommandResult::error(
                                        id,
                                        "invalid_params",
                                        "lease_id is required",
                                    )
                                }
                            }
                            CommandType::LeaseEnd => {
                                let lease_id =
                                    command.params.get("lease_id").and_then(|v| v.as_str());
                                recorder
                                    .stop(&command.device_udid, lease_id, "the lease ended")
                                    .await;
                                execute(&adb_path, platform, &command).await
                            }
                        };
                        // Only the error's code: its message may name what the device holds.
                        if let Some(error) = &result.error {
                            crate::telemetry::set_error(
                                &tracing::Span::current(),
                                error.code.clone(),
                            );
                        }
                        book.lock()
                            .unwrap()
                            .remember(kept_for_replay(command.command_type, &result));
                        let _ = results.send(result).await;
                    }
                    .instrument(span),
                );
            }
        }
        Ok(())
    }
}

/// Marks a command as running in the lease book until dropped.
struct RunningMark {
    book: Arc<Mutex<LeaseBook>>,
    command_id: String,
}

impl Drop for RunningMark {
    fn drop(&mut self) {
        // Not unwrap: a drop while unwinding must not panic again.
        if let Ok(mut book) = self.book.lock() {
            book.finish(&self.command_id);
        }
    }
}

/// How often a re-sent command looks for its first run's result.
const IN_PROGRESS_POLL: Duration = Duration::from_millis(250);

/// Send the first run's result of a re-sent command once it ends.
async fn answer_when_finished(
    book: Arc<Mutex<LeaseBook>>,
    command_id: String,
    results: mpsc::Sender<CommandResult>,
) {
    loop {
        let (result, running) = {
            let book = book.lock().unwrap();
            (book.result_of(&command_id), book.is_running(&command_id))
        };
        if let Some(result) = result {
            let _ = results.send(result).await;
            return;
        }
        if !running {
            let _ = results
                .send(CommandResult::error(
                    &command_id,
                    "internal_error",
                    "the first run of this command ended without a result",
                ))
                .await;
            return;
        }
        sleep(IN_PROGRESS_POLL).await;
    }
}

/// Carry out an accepted command. A grant checks the device is actually usable; a failure here
/// is the device's fault and counts toward quarantine on the Hub.
/// How long a session start or cleanup waits for a simulator's grant work: its first baseline
/// (130 s at most: a boot and the wait for its app list) and the settings read (20 s), with a
/// little to spare (`cleanup.rs`). The Hub gives a simulator's `automation.start` this much more
/// than a real device's, with a margin (`SIMULATOR_SETTLE_ALLOWANCE_MS`, 180 s, in
/// `packages/hub/src/automation/AutomationService.ts`): keep this below it.
const SETTLE_WAIT: Duration = Duration::from_secs(160);

/// Wait until a simulator's grant has booted it and recorded its baseline and settings; at
/// once for any other device.
async fn wait_settled(settling: &DeviceLocks, udid: &str) {
    if !settled(settling, udid).await {
        warn!(
            device = udid,
            "the simulator's grant is still recording its settings; going ahead"
        );
    }
}

/// Whether a simulator's grant work finished within [`SETTLE_WAIT`]; at once true for any
/// other device.
async fn settled(settling: &DeviceLocks, udid: &str) -> bool {
    settled_within(settling, udid, SETTLE_WAIT).await
}

async fn settled_within(settling: &DeviceLocks, udid: &str, limit: Duration) -> bool {
    !crate::simulator::is_simulator(udid) || timeout(limit, settling.lock(udid)).await.is_ok()
}

/// A real iPhone's capture starting or stopping re-enumerates it on usbmuxd (`ios_usb.rs`), which
/// cuts the running session's WebDriverAgent and Appium connections; nothing can hold those.
fn warn_mid_session_capture(platform: Option<Platform>, udid: &str, session: bool, what: &str) {
    // Beside the lease's held capture (`ios_hold.rs`) the recording changes nothing on usbmuxd.
    if session
        && platform == Some(Platform::Ios)
        && !crate::simulator::is_simulator(udid)
        && !crate::ios_hold::present(udid)
    {
        warn!(
            device = udid,
            what,
            "recording changed under a running iPhone session; the phone's re-enumeration may cut \
             its WebDriverAgent connection"
        );
    }
}

/// `automation.start`: counted as starting from the moment it arrives, so a `device.configure`
/// that would restart the device's apps is refused meanwhile, and on a simulator run only once
/// its grant has recorded the settings, so a session's own `appium:language` is never recorded
/// as the value to put back (docs/adr/0039).
async fn start_after_grant<T>(
    starting: &crate::automation::Starting,
    settling: &DeviceLocks,
    udid: &str,
    start: impl std::future::Future<Output = T>,
) -> T {
    let _starting = starting.mark(udid);
    wait_settled(settling, udid).await;
    // A recorded iPhone session's capture is launched at the grant; WebDriverAgent started
    // before the phone came back from that capture's re-enumeration loses its connection.
    crate::ios_usb::wait_settled(udid).await;
    start.await
}

async fn execute(adb_path: &str, platform: Option<Platform>, command: &Command) -> CommandResult {
    let id = &command.command_id;
    match command.command_type {
        CommandType::LeaseGrant => {
            // iOS devices were checked paired and booted by discovery moments ago.
            let reachable = match platform {
                Some(Platform::Android) => adb::is_ready(adb_path, &command.device_udid).await,
                Some(Platform::Ios) => true,
                None => false,
            };
            if reachable {
                info!(
                    device = command.device_udid,
                    token = command.fencing_token,
                    "lease granted"
                );
                CommandResult::ok(id, object(json!({ "device_state": "ready" })))
            } else {
                warn!(
                    device = command.device_udid,
                    "lease granted but device is not reachable"
                );
                CommandResult::error(id, "device_unreachable", "the device cannot be reached")
            }
        }
        CommandType::LeaseEnd => {
            info!(
                device = command.device_udid,
                token = command.fencing_token,
                "lease ended"
            );
            CommandResult::ok(id, Map::new())
        }
        CommandType::StreamOpen
        | CommandType::StreamClose
        | CommandType::AutomationStart
        | CommandType::AutomationStop
        | CommandType::DeviceCleanup
        | CommandType::AppInstall
        | CommandType::AppUninstall
        | CommandType::AppLaunch
        | CommandType::AppTerminate
        | CommandType::DeviceScreenshot
        | CommandType::DeviceConfigure
        | CommandType::DeviceLogsOpen
        | CommandType::DeviceLogsClose
        | CommandType::DeviceClipboard
        | CommandType::DeviceNetwork
        | CommandType::NetworkCapture
        | CommandType::RecordingStart
        | CommandType::RecordingStop => CommandResult::error(
            id,
            "internal_error",
            "only lease commands are carried out here; the others have their own handlers",
        ),
    }
}

/// What is remembered to answer a re-sent command. A clipboard read is not answered from memory:
/// its text is not kept (docs/adr/0029).
fn kept_for_replay(command_type: CommandType, result: &CommandResult) -> CommandResult {
    if command_type == CommandType::DeviceClipboard && result.status == CommandStatus::Ok {
        return CommandResult::error(
            &result.command_id,
            "not_kept",
            "the clipboard is not kept for re-sent commands; read it again",
        );
    }
    result.clone()
}

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

async fn send(sink: &mut Sink, seq: &mut u64, body: Body) -> Result<()> {
    let text = encode(*seq, &body);
    *seq += 1;
    sink.send(WsMessage::Text(text)).await?;
    Ok(())
}

/// Between half and all of `base`, so many Nodes restarting together do not reconnect in step.
fn jitter(base: Duration) -> Duration {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let fraction = 0.5 + (nanos % 1000) as f64 / 2000.0;
    base.mul_f64(fraction)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_simulator_session_starts_only_after_its_grant_and_counts_as_starting_meanwhile() {
        let udid = "SIM-SETTLE-1";
        crate::simulator::mark_for_test(udid);
        let starting = crate::automation::Starting::default();
        let settling: Arc<DeviceLocks> = Arc::default();
        let grant = settling.lock(udid).await;
        let ran = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let task = tokio::spawn({
            let (starting, settling, ran) = (starting.clone(), settling.clone(), ran.clone());
            async move {
                let start = async { ran.store(true, std::sync::atomic::Ordering::SeqCst) };
                start_after_grant(&starting, &settling, udid, start).await
            }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        // Waiting for the grant's record: not started, but a configure would see it as busy.
        assert!(!ran.load(std::sync::atomic::Ordering::SeqCst));
        assert!(starting.on(udid));
        drop(grant);
        task.await.unwrap();
        assert!(ran.load(std::sync::atomic::Ordering::SeqCst));
        assert!(!starting.on(udid));
        // A real phone never waits.
        let _held = settling.lock("PHONE-1").await;
        tokio::time::timeout(
            Duration::from_secs(1),
            start_after_grant(&starting, &settling, "PHONE-1", async {}),
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn a_session_start_waits_while_a_capture_re_enumerates_the_iphone() {
        let udid = "00008150-HUB-USB-GATE";
        let starting = crate::automation::Starting::default();
        let settling: Arc<DeviceLocks> = Arc::default();
        let capture = crate::ios_usb::GATE.hold(udid);
        let ran = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let task = tokio::spawn({
            let (starting, settling, ran) = (starting.clone(), settling.clone(), ran.clone());
            async move {
                let start = async { ran.store(true, std::sync::atomic::Ordering::SeqCst) };
                start_after_grant(&starting, &settling, udid, start).await
            }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        // WebDriverAgent started now would lose its connection when the phone drops.
        assert!(!ran.load(std::sync::atomic::Ordering::SeqCst));
        assert!(starting.on(udid));
        drop(capture);
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap();
        assert!(ran.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn the_settle_wait_covers_the_grant_work_and_fits_in_the_hubs_allowance() {
        use crate::cleanup::{SIMULATOR_BASELINE_TIMEOUT, SIMULATOR_SETTINGS_TIMEOUT};
        // `SIMULATOR_SETTLE_ALLOWANCE_MS` in packages/hub/src/automation/AutomationService.ts:
        // what the Hub adds to a simulator's automation.start timeout (docs/adr/0039).
        const HUB_SIMULATOR_ALLOWANCE: Duration = Duration::from_secs(180);
        assert!(SETTLE_WAIT >= SIMULATOR_BASELINE_TIMEOUT + SIMULATOR_SETTINGS_TIMEOUT);
        assert!(SETTLE_WAIT < HUB_SIMULATOR_ALLOWANCE);
    }

    #[tokio::test]
    async fn an_app_command_on_a_simulator_waits_for_its_grant_and_a_phone_never_does() {
        let udid = "SIM-SETTLE-APPS";
        crate::simulator::mark_for_test(udid);
        let settling: Arc<DeviceLocks> = Arc::default();
        let grant = settling.lock(udid).await;
        // Still listing its apps: an install is not let through (it is refused device_busy).
        assert!(!settled_within(&settling, udid, Duration::from_millis(50)).await);
        let waiting = tokio::spawn({
            let settling = settling.clone();
            async move { settled_within(&settling, udid, Duration::from_secs(5)).await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        drop(grant);
        assert!(waiting.await.unwrap());
        let _held = settling.lock("PHONE-2").await;
        assert!(settled_within(&settling, "PHONE-2", Duration::from_millis(1)).await);
    }

    #[tokio::test]
    async fn a_command_re_sent_while_it_runs_gets_the_first_runs_result() {
        let book = Arc::new(Mutex::new(LeaseBook::default()));
        book.lock().unwrap().begin("cleanup:1");
        let (tx, mut rx) = mpsc::channel(4);
        tokio::spawn(answer_when_finished(book.clone(), "cleanup:1".into(), tx));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            rx.try_recv().is_err(),
            "answered before the first run ended"
        );
        let result = CommandResult::ok("cleanup:1", Map::new());
        book.lock().unwrap().remember(result.clone());
        let answered = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .unwrap();
        assert_eq!(answered, Some(result));

        // A first run that ended without a result (it panicked) is answered as an error.
        book.lock().unwrap().begin("c2");
        let mark = RunningMark {
            book: book.clone(),
            command_id: "c2".into(),
        };
        let (tx, mut rx) = mpsc::channel(4);
        tokio::spawn(answer_when_finished(book.clone(), "c2".into(), tx));
        drop(mark);
        let answered = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(answered.error.unwrap().code, "internal_error");
    }

    #[test]
    fn never_keeps_clipboard_text_for_a_re_sent_command() {
        let read = CommandResult::ok("c1", object(json!({ "text": "otp 123456" })));
        let kept = kept_for_replay(CommandType::DeviceClipboard, &read);
        assert_eq!(kept.status, CommandStatus::Error);
        assert!(!format!("{kept:?}").contains("123456"));
        let shot = CommandResult::ok("c2", object(json!({ "artifact_id": "a" })));
        assert_eq!(kept_for_replay(CommandType::DeviceScreenshot, &shot), shot);
    }

    #[test]
    fn jitter_stays_within_half_and_full() {
        for _ in 0..100 {
            let d = jitter(Duration::from_secs(10));
            assert!(d >= Duration::from_secs(5) && d <= Duration::from_secs(10));
        }
    }
}
