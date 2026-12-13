//! Device screen streams. On stream.open the Node starts a capture source for the device (scrcpy
//! on Android, the XenonCapture helper on iOS) and opens an outbound media channel to the Hub,
//! sending H.264 frames and applying the input the Hub forwards.

use crate::cleanup::{Runner, Runners, Started};
use crate::config::Config;
use crate::ios::{self, InputRunner};
use crate::leases::LeaseBook;
use crate::mp4::{sps_dimensions, ParameterSets};
use crate::pasted::Pastes;
use crate::scrcpy::{self, ACTION_DOWN, ACTION_MOVE, ACTION_UP};
use anyhow::{anyhow, bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};
use tokio::task::AbortHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tracing::{info, warn};
use xenon_proto::{
    encode_media_frame, Command, CommandResult, InputEvent, MediaInput, MediaKeyframeRequest,
    MediaMeta, Platform, ReportedDevice, TouchAction,
};

/// Longer than the grace a dropped runner's process trees get to end.
const CLEANUP_RUNNER_RETRY: Duration = Duration::from_secs(12);

/// Listed in `supported_commands`: the Node answers a media channel's `stream.keyframe`.
pub const KEYFRAME_CAPABILITY: &str = "stream.keyframe";
/// Restarting the encoder resets every viewer's decoder, so requests closer together than this
/// are ignored; the keyframe the last one asked for is on its way.
const KEYFRAME_MIN_INTERVAL: Duration = Duration::from_secs(2);
/// A control message the server does not take within this is a stalled server. A write cut
/// short leaves half a message on the socket, so the stream ends rather than carrying on.
const CONTROL_WRITE_TIMEOUT: Duration = Duration::from_secs(2);

/// What the frame reader hands the stream task, in stream order.
enum Picture {
    /// The picture's size changed (a rotation); its codec config follows.
    Size(u32, u32),
    Frame(scrcpy::Frame),
}

/// Write one control message, bounded by `CONTROL_WRITE_TIMEOUT`.
async fn write_control(socket: &mut TcpStream, bytes: &[u8]) -> Result<()> {
    tokio::time::timeout(CONTROL_WRITE_TIMEOUT, socket.write_all(bytes))
        .await
        .context("the scrcpy control socket stalled")?
        .context("writing to the scrcpy control socket")
}

pub struct Streams {
    adb: String,
    ios_capture_app: Option<PathBuf>,
    ios_input_xctestrun: Option<PathBuf>,
    ios_input_port_base: u16,
    /// e.g. ws://hub:4723/ws/nodes/media/
    media_base: String,
    tls: crate::tls::HubTls,
    identity: Mutex<Option<(String, String)>>,
    running: Mutex<HashMap<String, AbortHandle>>,
    /// Input runner ports already handed to iOS devices, so each device keeps its own.
    ios_ports: Mutex<HashMap<String, u16>>,
    /// The input runner of each iOS device with a stream, while it runs; cleanup presses Home
    /// through it.
    ios_runners: Mutex<HashMap<String, Weak<InputRunner>>>,
    /// Held per iOS device from before an input runner starts until it has fully stopped,
    /// whether a stream or a cleanup started it: two runners on one phone would share a port
    /// and end each other's test session, and a stopping one still holds both for seconds.
    ios_runner_gates: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    book: Arc<Mutex<LeaseBook>>,
    inventory: watch::Receiver<Vec<ReportedDevice>>,
    pastes: Arc<Pastes>,
}

/// The media channel prefix on the same Hub as the Node endpoint.
pub fn media_base(hub_url: &str) -> String {
    let origin = match hub_url.find("://") {
        Some(i) => match hub_url[i + 3..].find('/') {
            Some(j) => &hub_url[..i + 3 + j],
            None => hub_url,
        },
        None => hub_url,
    };
    format!("{origin}{}", xenon_proto::NODE_MEDIA_WS_PREFIX)
}

/// Keeps a stream's capture source alive; dropping it stops capture and cleans up.
/// Held only for its Drop, never read.
#[allow(dead_code)]
enum Source {
    Android(scrcpy::Session),
    Ios(ios::Capture),
}

/// Where a stream's input goes.
enum Control {
    Android {
        socket: TcpStream,
    },
    /// Handled by `ios::input_task`, so a slow runner never holds up video.
    Ios {
        events: mpsc::Sender<InputEvent>,
    },
}

impl Streams {
    pub fn new(
        config: &Config,
        book: Arc<Mutex<LeaseBook>>,
        inventory: watch::Receiver<Vec<ReportedDevice>>,
    ) -> Self {
        Streams {
            adb: config.adb.clone(),
            ios_capture_app: config.ios_capture_app.clone(),
            ios_input_xctestrun: config.ios_input_xctestrun.clone(),
            ios_input_port_base: config.ios_input_port_base,
            media_base: media_base(&config.hub_url),
            tls: config.tls.clone(),
            identity: Mutex::new(None),
            running: Mutex::new(HashMap::new()),
            ios_ports: Mutex::new(HashMap::new()),
            ios_runner_gates: Mutex::new(HashMap::new()),
            ios_runners: Mutex::new(HashMap::new()),
            book,
            inventory,
            pastes: Arc::new(Pastes::in_memory()),
        }
    }

    /// Where pasted-into devices are recorded for cleanup.
    pub fn with_pastes(mut self, pastes: Arc<Pastes>) -> Self {
        self.pastes = pastes;
        self
    }

    /// The credential the media channel authenticates with; set once the Hub welcomes the Node.
    pub fn set_identity(&self, node_id: &str, credential: &str) {
        *self.identity.lock().unwrap() = Some((node_id.to_string(), credential.to_string()));
    }

    pub async fn open(self: Arc<Self>, command: &Command) -> CommandResult {
        let id = &command.command_id;
        let Some(stream_id) = command
            .params
            .get("stream_id")
            .and_then(Value::as_str)
            .map(String::from)
        else {
            return CommandResult::error(id, "invalid_params", "stream_id is required");
        };
        let max_size = command
            .params
            .get("max_size")
            .and_then(Value::as_u64)
            .unwrap_or(1280)
            .clamp(320, 4096) as u32;
        if self.running.lock().unwrap().contains_key(&stream_id) {
            return CommandResult::ok(id, object(json!({ "stream_id": stream_id })));
        }
        match self
            .clone()
            .start(&command.device_udid, &stream_id, max_size)
            .await
        {
            Ok((width, height)) => CommandResult::ok(
                id,
                object(json!({ "stream_id": stream_id, "width": width, "height": height })),
            ),
            Err(e) => {
                warn!(device = command.device_udid, error = %e, "could not start stream");
                CommandResult::error(id, "stream_failed", format!("{e:#}"))
            }
        }
    }

    pub fn close(&self, command: &Command) -> CommandResult {
        let stream_id = command
            .params
            .get("stream_id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if let Some(task) = self.running.lock().unwrap().remove(stream_id) {
            task.abort();
            info!(
                device = command.device_udid,
                stream_id, "stream closed by Hub"
            );
        }
        CommandResult::ok(&command.command_id, Map::new())
    }

    /// Stop every stream, e.g. when the Hub connection is lost and the Hub forgets them.
    pub fn close_all(&self) {
        for (_, task) in self.running.lock().unwrap().drain() {
            task.abort();
        }
    }

    fn ios_port(&self, udid: &str) -> u16 {
        let mut ports = self.ios_ports.lock().unwrap();
        let next = self.ios_input_port_base + 2 * ports.len() as u16;
        *ports.entry(udid.to_string()).or_insert(next)
    }

    async fn start(
        self: Arc<Self>,
        udid: &str,
        stream_id: &str,
        max_size: u32,
    ) -> Result<(u32, u32)> {
        let (node_id, credential) = self
            .identity
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| anyhow!("not connected to the Hub"))?;
        let device = self
            .inventory
            .borrow()
            .iter()
            .find(|d| d.udid == udid)
            .cloned()
            .ok_or_else(|| anyhow!("device {udid} is not attached"))?;

        if device.platform == Platform::Ios && crate::simulator::is_simulator(udid) {
            return self
                .start_simulator(udid, stream_id, &node_id, &credential)
                .await;
        }

        // The frame size input is mapped to. It changes after a rotation: scrcpy 3.x+ announces the
        // new one; the iOS capture helper starts a new encoder, whose SPS carries it (XEN-044).
        let size = Arc::new(Mutex::new((0u32, 0u32)));
        // Start the capture source; both deliver the same frame layout.
        let (source, video, control, width, height) = match device.platform {
            Platform::Android => {
                let mut session = scrcpy::start(&self.adb, udid, max_size, None).await?;
                let video = session.video.take().expect("a new session has its video");
                let socket = session
                    .control
                    .take()
                    .expect("a new session has its control socket");
                let (w, h) = (session.width, session.height);
                (
                    Source::Android(session),
                    video,
                    Control::Android { socket },
                    w,
                    h,
                )
            }
            Platform::Ios => {
                let Some(app) = self.ios_capture_app.clone() else {
                    bail!(
                        "iOS streaming is not configured on this Node (set XENON_IOS_CAPTURE_APP)"
                    );
                };
                // Beside the lease's held capture (`ios_hold.rs`) ours changes nothing on
                // usbmuxd, once that one is up. Otherwise, as the phone's first capture, it
                // re-enumerates the phone: what touches the phone waits that out, and the last
                // capture to close does the same.
                let joining = crate::ios_hold::present(udid)
                    && crate::ios_hold::wait_up(udid, crate::ios_hold::UP_WAIT).await;
                let first = !joining && ios::captures_open(udid) == 0;
                let probe: Arc<dyn crate::ios_usb::UsbProbe> = Arc::new(crate::ios_usb::Usbmuxd);
                let hold = first.then(|| crate::ios_usb::GATE.hold(udid));
                let before = match hold {
                    Some(_) => probe.device_id(udid).await,
                    None => None,
                };
                let opened = ios::start_capture(&app, udid, device.name.as_deref(), max_size).await;
                let expect = if opened.is_ok() {
                    crate::ios_usb::AFTER_START
                } else {
                    crate::ios_usb::AFTER_FAILED_START
                };
                if let Some(hold) = hold {
                    crate::ios_usb::settle_then_release(probe, udid, before, expect, hold);
                }
                let mut capture = opened?;
                capture.guard_last_close();
                let video = capture.video.take().expect("a new capture has its video");
                let (w, h) = (capture.width, capture.height);
                let (events_tx, events_rx) = mpsc::channel(256);
                let runner = self.clone().start_input_runner(udid);
                tokio::spawn(ios::input_task(
                    runner,
                    size.clone(),
                    events_rx,
                    udid.to_string(),
                ));
                (
                    Source::Ios(capture),
                    video,
                    Control::Ios { events: events_tx },
                    w,
                    h,
                )
            }
        };

        let mut request = format!("{}{}", self.media_base, stream_id).into_client_request()?;
        request
            .headers_mut()
            .insert("x-xenon-node-id", HeaderValue::from_str(&node_id)?);
        request.headers_mut().insert(
            "x-xenon-node-credential",
            HeaderValue::from_str(&credential)?,
        );
        let (socket, _) = self
            .tls
            .connect(request)
            .await
            .context("opening the media channel")?;
        let (mut sink, mut inbound) = socket.split();
        let meta = MediaMeta {
            codec: "h264".into(),
            width,
            height,
        };
        sink.send(WsMessage::Text(serde_json::to_string(&meta)?))
            .await?;
        info!(device = udid, platform = ?device.platform, stream_id, width, height, "stream started");

        // read_frame is not cancellation-safe: dropped mid-frame it loses bytes and the stream
        // desynchronizes. It runs in its own task and hands over whole frames, so the select
        // below can wake for input at any time.
        let mut video = video;
        let (frames_tx, mut frames) = mpsc::channel(120);
        *size.lock().unwrap() = (width, height);
        let reader_size = size.clone();
        let platform = device.platform;
        let reader = tokio::spawn(async move {
            // A new size is announced before the frames that carry it, so the Hub's meta (what a
            // late viewer is told) follows a rotation. An encoder restart at the same size, such
            // as a keyframe request, announces nothing.
            let resized = |new: (u32, u32)| {
                let mut size = reader_size.lock().unwrap();
                let changed = *size != new;
                *size = new;
                changed.then_some(Picture::Size(new.0, new.1))
            };
            loop {
                let (size, frame) = match platform {
                    Platform::Android => match scrcpy::read_packet(&mut video).await {
                        Ok(scrcpy::Packet::Session { width, height }) => {
                            match resized((width, height)) {
                                Some(size) => (Some(size), None),
                                None => continue,
                            }
                        }
                        Ok(scrcpy::Packet::Frame(frame)) => (None, Some(Ok(frame))),
                        Err(e) => (None, Some(Err(e))),
                    },
                    Platform::Ios => {
                        let frame = scrcpy::read_frame(&mut video).await;
                        let size = match &frame {
                            Ok(frame) => frame
                                .config
                                .then(|| ParameterSets::parse(&frame.data))
                                .flatten()
                                .and_then(|sets| sps_dimensions(&sets.sps))
                                .and_then(&resized),
                            Err(_) => None,
                        };
                        (size, Some(frame))
                    }
                };
                if let Some(size) = size {
                    if frames_tx.send(Ok(size)).await.is_err() {
                        return;
                    }
                }
                let Some(frame) = frame else { continue };
                let failed = frame.is_err();
                if frames_tx.send(frame.map(Picture::Frame)).await.is_err() || failed {
                    return;
                }
            }
        });

        let udid = udid.to_string();
        let stream_key = stream_id.to_string();
        let streams = self.clone();
        let mut control = control;
        let mut stall = StallClock::new((platform == Platform::Ios).then_some(IOS_STALL));
        let task = tokio::spawn(async move {
            let _reader = AbortOnDrop(reader);
            let mut last_keyframe_request: Option<Instant> = None;
            let outcome: Result<()> = async {
                loop {
                    tokio::select! {
                        limit = stall.stalled() => {
                            // Said, not acted on: a locked phone with its display off may send
                            // nothing either (not measured), and ending its stream would have
                            // viewers reopen it over and over, each open re-enumerating the phone.
                            warn!(device = udid, seconds = limit.as_secs(), "no picture from the device; its capture has stopped or its screen is off");
                            stall.silent();
                        }
                        picture = frames.recv() => {
                            match picture.ok_or_else(|| anyhow!("video reader stopped"))?? {
                                Picture::Size(width, height) => {
                                    info!(device = udid, width, height, "stream size changed");
                                    let meta = MediaMeta { codec: "h264".into(), width, height };
                                    sink.send(WsMessage::Text(serde_json::to_string(&meta)?)).await?;
                                }
                                Picture::Frame(frame) => {
                                    let bytes = encode_media_frame(frame.config, frame.keyframe, frame.pts_us, &frame.data);
                                    sink.send(WsMessage::Binary(bytes)).await?;
                                    // After the send: one held up by a slow Hub is not the capture's
                                    // silence, and the frames waiting behind it prove there is none.
                                    if stall.frame() {
                                        info!(device = udid, "the device's picture is back");
                                    }
                                }
                            }
                        }
                        message = inbound.next() => match message {
                            None | Some(Ok(WsMessage::Close(_))) => return Ok(()),
                            Some(Err(e)) => return Err(e.into()),
                            Some(Ok(WsMessage::Text(text))) => {
                                if serde_json::from_str::<MediaKeyframeRequest>(&text).is_ok() {
                                    // Only scrcpy can restart its encoder on request; the iOS
                                    // helper sends a keyframe of its own every few seconds.
                                    let Control::Android { socket } = &mut control else { continue };
                                    if last_keyframe_request.is_some_and(|at| at.elapsed() < KEYFRAME_MIN_INTERVAL) {
                                        continue;
                                    }
                                    last_keyframe_request = Some(Instant::now());
                                    write_control(socket, &scrcpy::reset_video()).await?;
                                    continue;
                                }
                                let Some(event) = streams.authorized_event(&udid, &text) else { continue };
                                match &mut control {
                                    Control::Android { socket } => {
                                        // Written down first, so cleanup clears the clipboard
                                        // even if the Node restarts before the lease ends.
                                        if matches!(event, InputEvent::Paste { .. }) {
                                            if let Err(e) = streams.pastes.record(&udid) {
                                                warn!(device = udid, error = %e, "not pasting: it could not be recorded for cleanup");
                                                continue;
                                            }
                                        }
                                        let (width, height) = *size.lock().unwrap();
                                        write_control(socket, &android_bytes(event, width, height)).await?;
                                    }
                                    Control::Ios { events } => {
                                        if events.try_send(event).is_err() {
                                            warn!(device = udid, "iOS input queue full; dropping input");
                                        }
                                    }
                                }
                            }
                            Some(Ok(_)) => {}
                        },
                    }
                }
            }
            .await;
            match outcome {
                Ok(()) => info!(device = udid, "stream ended by Hub"),
                Err(e) => warn!(device = udid, error = %e, "stream stopped"),
            }
            streams.running.lock().unwrap().remove(&stream_key);
            // Dropping the source stops capture (and, on Android, removes the port forward);
            // dropping the iOS event sender ends the input task and its runner.
            drop(control);
            drop(source);
        });
        self.running
            .lock()
            .unwrap()
            .insert(stream_id.to_string(), task.abort_handle());
        Ok((width, height))
    }

    /// A simulator's picture (docs/adr/0039): the MJPEG stream of the WebDriverAgent of the
    /// Appium session running on it, sent as JPEG frames, each a keyframe; input goes to the same
    /// WebDriverAgent. With no session there is no picture, and the open is refused saying so.
    async fn start_simulator(
        self: Arc<Self>,
        udid: &str,
        stream_id: &str,
        node_id: &str,
        credential: &str,
    ) -> Result<(u32, u32)> {
        let Some((wda_port, mjpeg_port)) = crate::simulator::session_ports(udid) else {
            bail!("a simulator's screen shows only while an Appium session runs on it");
        };
        let (frames_tx, mut frames) = mpsc::channel(30);
        let reader = tokio::spawn(crate::simulator::mjpeg_frames(mjpeg_port, frames_tx));
        let first = tokio::time::timeout(Duration::from_secs(15), frames.recv())
            .await
            .map_err(|_| anyhow!("the session's WebDriverAgent sent no picture"))?
            .ok_or_else(|| anyhow!("the session's WebDriverAgent sent no picture"))??;
        let (width, height) = crate::simulator::jpeg_size(&first)
            .ok_or_else(|| anyhow!("the session's WebDriverAgent sent a picture without a size"))?;

        let mut request = format!("{}{}", self.media_base, stream_id).into_client_request()?;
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
            .context("opening the media channel")?;
        let (mut sink, mut inbound) = socket.split();
        let meta = MediaMeta {
            codec: "jpeg".into(),
            width,
            height,
        };
        sink.send(WsMessage::Text(serde_json::to_string(&meta)?))
            .await?;
        info!(
            device = udid,
            stream_id, width, height, "simulator stream started"
        );

        let size = Arc::new(Mutex::new((width, height)));
        let (events_tx, events_rx) = mpsc::channel(256);
        tokio::spawn(ios::simulator_input_task(
            wda_port,
            size.clone(),
            events_rx,
            udid.to_string(),
        ));
        let started = Instant::now();
        let udid = udid.to_string();
        let stream_key = stream_id.to_string();
        let streams = self.clone();
        let task = tokio::spawn(async move {
            let _reader = AbortOnDrop(reader);
            let events = events_tx;
            let mut pending = Some(first);
            let outcome: Result<()> = async {
                loop {
                    if let Some(jpeg) = pending.take() {
                        if let Some(new) = crate::simulator::jpeg_size(&jpeg) {
                            *size.lock().unwrap() = new;
                        }
                        let pts = started.elapsed().as_micros() as u64;
                        sink.send(WsMessage::Binary(encode_media_frame(false, true, pts, &jpeg)))
                            .await?;
                    }
                    tokio::select! {
                        frame = frames.recv() => {
                            pending = Some(frame.ok_or_else(|| anyhow!("the picture stopped"))??);
                        }
                        message = inbound.next() => match message {
                            None | Some(Ok(WsMessage::Close(_))) => return Ok(()),
                            Some(Err(e)) => return Err(e.into()),
                            Some(Ok(WsMessage::Text(text))) => {
                                let Some(event) = streams.authorized_event(&udid, &text) else { continue };
                                if events.try_send(event).is_err() {
                                    warn!(device = udid, "simulator input queue full; dropping input");
                                }
                            }
                            Some(Ok(_)) => {}
                        },
                    }
                }
            }
            .await;
            match outcome {
                Ok(()) => info!(device = udid, "stream ended by Hub"),
                // Most often the session ended and took its WebDriverAgent with it.
                Err(e) => warn!(device = udid, error = %e, "simulator stream stopped"),
            }
            streams.running.lock().unwrap().remove(&stream_key);
        });
        self.running
            .lock()
            .unwrap()
            .insert(stream_id.to_string(), task.abort_handle());
        Ok((width, height))
    }

    /// Start the iOS input runner in the background; the receiver yields it once it is ready.
    /// It stops when the stream's input task ends and drops the last handle.
    pub fn start_input_runner(
        self: Arc<Self>,
        udid: &str,
    ) -> watch::Receiver<Option<Arc<InputRunner>>> {
        let (tx, rx) = watch::channel(None);
        let Some(xctestrun) = self.ios_input_xctestrun.clone() else {
            return rx;
        };
        let port = self.ios_port(udid);
        let gate = self.ios_runner_gate(udid);
        let udid = udid.to_string();
        tokio::spawn(async move {
            // A stream that ends while the runner is starting drops the start, and with it the
            // runner's process trees, whose watchdogs then end xcodebuild and iproxy.
            let started = tokio::select! {
                // After a cleanup's own runner has gone; from then on cleanup uses this one.
                // A start dropped half-way lets go of the gate at once, while the watchdogs are
                // still ending xcodebuild: a cleanup's start that loses to that is tried again.
                started = async {
                    let starting = gate.lock_owned().await;
                    (InputRunner::start(&xctestrun, &udid, port).await, starting)
                } => started,
                _ = tx.closed() => {
                    info!(udid, "stream ended before the iOS input runner was ready");
                    return;
                }
            };
            // Held until the runner has stopped, so a cleanup never starts a second one beside
            // it or beside what is left of it; a cleanup finds a listed runner without the gate.
            let (started, _gate) = started;
            match started {
                Ok(runner) => {
                    let runner = Arc::new(runner);
                    self.ios_runners
                        .lock()
                        .unwrap()
                        .insert(udid.clone(), Arc::downgrade(&runner));
                    ios::serve_until_unused(tx, runner).await;
                    info!(udid, "iOS input runner stopped");
                }
                Err(e) => {
                    warn!(udid, error = %e, "iOS input runner failed to start; stream is view-only")
                }
            }
        });
        rx
    }

    fn ios_runner_gate(&self, udid: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut gates = self.ios_runner_gates.lock().unwrap();
        gates.entry(udid.to_string()).or_default().clone()
    }

    /// How a cleanup reaches the device's input runner: the one a stream runs, else one started
    /// for the cleanup (only if it asks) and stopped when it is done. Streams wait meanwhile, and
    /// the cleanup waits for a stream's runner that is starting (then uses it) or stopping.
    pub fn cleanup_runners(self: &Arc<Self>, udid: &str) -> Runners {
        let running = self.ios_runner(udid).map(|r| r as Arc<dyn Runner>);
        let Some(xctestrun) = self.ios_input_xctestrun.clone() else {
            return Runners::new(running, None);
        };
        let (streams, udid) = (self.clone(), udid.to_string());
        let start = async move {
            let gate = loop {
                // A stream holds the gate for as long as its runner lives, so look for that
                // runner rather than wait for the gate alone.
                if let Some(runner) = streams.ios_runner(&udid) {
                    return Ok(Started {
                        runner,
                        stop: Box::pin(async {}),
                    });
                }
                match streams.ios_runner_gate(&udid).try_lock_owned() {
                    Ok(gate) => break gate,
                    Err(_) => tokio::time::sleep(Duration::from_millis(250)).await,
                }
            };
            let port = streams.ios_port(&udid);
            let runner = match InputRunner::start(&xctestrun, &udid, port).await {
                Ok(runner) => runner,
                // Once more: the remains of a runner whose start was dropped may have been in
                // the way, and they are gone within the watchdogs' grace.
                Err(e) => {
                    warn!(udid, error = %e, "input runner for cleanup did not start; trying once more");
                    tokio::time::sleep(CLEANUP_RUNNER_RETRY).await;
                    InputRunner::start(&xctestrun, &udid, port).await?
                }
            };
            let runner = Arc::new(runner);
            let ours = runner.clone();
            Ok(Started {
                runner,
                stop: Box::pin(async move {
                    // By now cleanup has let go of its handle; if not, the drop stops it.
                    if let Ok(runner) = Arc::try_unwrap(ours) {
                        runner.stop().await;
                    }
                    info!(udid, "iOS input runner started for cleanup stopped");
                    drop(gate);
                }),
            })
        };
        Runners::new(running, Some(Box::pin(start)))
    }

    /// The running input runner of an iOS device, if a stream started one.
    pub fn ios_runner(&self, udid: &str) -> Option<Arc<InputRunner>> {
        let mut runners = self.ios_runners.lock().unwrap();
        let runner = runners.get(udid).and_then(Weak::upgrade);
        if runner.is_none() {
            runners.remove(udid);
        }
        runner
    }

    /// Parse a forwarded input event and check it carries the current lease's token.
    fn authorized_event(&self, udid: &str, text: &str) -> Option<InputEvent> {
        let input: MediaInput = match serde_json::from_str(text) {
            Ok(input) => input,
            Err(e) => {
                warn!(device = udid, error = %e, "ignoring malformed input");
                return None;
            }
        };
        let token: u64 = input.fencing_token.parse().ok()?;
        // The Hub already checked the lease; the Node checks again so a stale Hub cannot drive it.
        if !self.book.lock().unwrap().allows_input(udid, token) {
            warn!(
                device = udid,
                token, "refusing input from a lease that is not current"
            );
            return None;
        }
        // The protocol's bound, checked again here: scrcpy allocates whatever length it is told.
        // Refused whole, like the Hub: half a pasted token is worse than none. Never logged.
        if let InputEvent::Paste { text } = &input.event {
            if text.chars().count() > PASTE_MAX_CHARS {
                warn!(device = udid, "refusing a paste that is too long");
                return None;
            }
        }
        Some(input.event)
    }
}

/// The protocol's bound on one paste.
const PASTE_MAX_CHARS: usize = 5000;

/// scrcpy control bytes for one input event, with touches clamped to the screen.
fn android_bytes(event: InputEvent, width: u32, height: u32) -> Vec<u8> {
    let clamp = |v: f64, max: u32| v.round().clamp(0.0, max.saturating_sub(1) as f64) as i32;
    match event {
        InputEvent::Touch { action, x, y } => {
            let action = match action {
                TouchAction::Down => ACTION_DOWN,
                TouchAction::Move => ACTION_MOVE,
                TouchAction::Up => ACTION_UP,
            };
            scrcpy::touch(
                action,
                clamp(x, width),
                clamp(y, height),
                width as u16,
                height as u16,
            )
        }
        InputEvent::Key { keycode } => scrcpy::key_press(keycode),
        InputEvent::Text { text } => scrcpy::text(&text.chars().take(300).collect::<String>()),
        InputEvent::Paste { text } => scrcpy::set_clipboard(0, &text, true),
        InputEvent::Scroll { x, y, dx, dy } => scrcpy::scroll(
            clamp(x, width),
            clamp(y, height),
            width as u16,
            height as u16,
            dx,
            dy,
        ),
    }
}

/// How long an iPhone's capture may send no frame before the Node says so: as long as a start
/// waits for the first one. An awake phone's capture sends its 60 or so frames a second whether
/// or not the screen changes, so a silence is macOS having stopped the capture without a
/// disconnect (docs/adr/0006) or, perhaps, the phone's display being off. The stream is kept
/// either way. Android has no such limit: scrcpy sends nothing while the screen is still.
pub(crate) const IOS_STALL: Duration = Duration::from_secs(20);

/// Times the silence since a stream's last frame. Kept apart from the frame channel so that
/// something else waking the stream's loop (a viewer's input) does not start the wait again.
pub(crate) struct StallClock {
    limit: Option<Duration>,
    last: tokio::time::Instant,
    /// This silence has been reported; nothing more until a frame comes.
    silent: bool,
}

impl StallClock {
    /// `limit` None never stalls.
    pub(crate) fn new(limit: Option<Duration>) -> Self {
        StallClock {
            limit,
            last: tokio::time::Instant::now(),
            silent: false,
        }
    }

    /// A frame came; true when it ends a silence that was reported.
    pub(crate) fn frame(&mut self) -> bool {
        self.last = tokio::time::Instant::now();
        std::mem::take(&mut self.silent)
    }

    /// The silence `stalled` resolved for has been reported.
    pub(crate) fn silent(&mut self) {
        self.silent = true;
    }

    /// Resolves, with the limit, once no frame has come for that long; once per silence.
    pub(crate) async fn stalled(&self) -> Duration {
        match self.limit {
            Some(limit) if !self.silent => {
                tokio::time::sleep_until(self.last + limit).await;
                limit
            }
            _ => std::future::pending().await,
        }
    }
}

/// Stops a spawned task when its owner goes away, so an aborted stream also stops its reader.
pub(crate) struct AbortOnDrop(pub(crate) tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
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
    use xenon_proto::CommandType;

    #[tokio::test(start_paused = true)]
    async fn a_stream_stalls_only_after_its_limit_of_silence_since_the_last_frame() {
        let mut clock = StallClock::new(Some(Duration::from_secs(20)));
        tokio::time::advance(Duration::from_secs(15)).await;
        clock.frame();
        // 19 s after that frame, 34 s after the start: something else waking the loop in
        // between (the wait is asked for again each time) must not have moved the deadline.
        for _ in 0..19 {
            let waited = tokio::time::timeout(Duration::from_secs(1), clock.stalled()).await;
            assert!(waited.is_err(), "not stalled within 20 s of a frame");
        }
        let waited = tokio::time::timeout(Duration::from_secs(2), clock.stalled()).await;
        assert_eq!(waited.ok(), Some(Duration::from_secs(20)));
    }

    #[tokio::test(start_paused = true)]
    async fn a_silence_is_reported_once_and_its_end_is_noticed() {
        let mut clock = StallClock::new(Some(Duration::from_secs(20)));
        assert!(
            !clock.frame(),
            "a frame in a running stream ends no silence"
        );
        assert_eq!(clock.stalled().await, Duration::from_secs(20));
        clock.silent();
        let again = tokio::time::timeout(Duration::from_secs(3600), clock.stalled()).await;
        assert!(again.is_err(), "the same silence is not reported twice");
        assert!(
            clock.frame(),
            "the first frame after it says the picture is back"
        );
        assert_eq!(clock.stalled().await, Duration::from_secs(20));
    }

    #[tokio::test(start_paused = true)]
    async fn a_stream_without_a_limit_never_stalls() {
        let clock = StallClock::new(None);
        let waited = tokio::time::timeout(Duration::from_secs(3600), clock.stalled()).await;
        assert!(
            waited.is_err(),
            "a still Android screen sends nothing, and that is no fault"
        );
    }

    fn grant(token: u64) -> Command {
        Command {
            command_id: format!("g{token}"),
            command_type: CommandType::LeaseGrant,
            device_udid: "pixel".into(),
            fencing_token: token.to_string(),
            deadline: "2999-01-01T00:00:00Z".into(),
            params: Map::new(),
        }
    }

    fn streams(book: Arc<Mutex<LeaseBook>>) -> Streams {
        let config = Config {
            hub_url: "ws://hub/ws/nodes".into(),
            name: "test".into(),
            enrollment_token: None,
            tls: crate::tls::HubTls::plain(),
            state_path: "/tmp/unused.json".into(),
            adb: "adb".into(),
            net_proxy_device_port: crate::net_tunnel::DEFAULT_DEVICE_PROXY_PORT,
            ios_capture_app: None,
            ios_hold_capture: true,
            ios_input_xctestrun: None,
            ios_input_port_base: 8200,
            ios_wda_xctestrun: None,
            ios_simulators: None,
            ios_renew_command: None,
            ios_renew_before: std::time::Duration::from_secs(0),
            iproxy: "iproxy".into(),
            appium: "appium".into(),
            appium_args: Vec::new(),
            ideviceinstaller: "ideviceinstaller".into(),
            cleanup_keep: Vec::new(),
            android_settings_apk: None,
            ios_proxy: None,
        };
        Streams::new(&config, book, watch::channel(Vec::new()).1)
    }

    #[test]
    fn derives_the_media_prefix_from_the_node_endpoint() {
        assert_eq!(
            media_base("ws://hub:4723/ws/nodes"),
            "ws://hub:4723/ws/nodes/media/"
        );
        assert_eq!(
            media_base("wss://hub.example.com/ws/nodes"),
            "wss://hub.example.com/ws/nodes/media/"
        );
    }

    #[test]
    fn applies_input_only_under_the_current_lease() {
        let book = Arc::new(Mutex::new(LeaseBook::default()));
        let streams = streams(book.clone());
        let touch = |token: u64| {
            format!(
                r#"{{"type":"input","fencing_token":"{token}","event":{{"kind":"touch","action":"down","x":5000,"y":-3}}}}"#
            )
        };
        // No lease at all: refused.
        assert!(streams.authorized_event("pixel", &touch(1)).is_none());

        book.lock().unwrap().apply(&grant(5));
        let event = streams
            .authorized_event("pixel", &touch(5))
            .expect("current lease");
        let bytes = android_bytes(event, 576, 1280);
        // Coordinates are clamped to the screen.
        assert_eq!(&bytes[10..14], &575i32.to_be_bytes());
        assert_eq!(&bytes[14..18], &0i32.to_be_bytes());

        // A newer lease supersedes the old token.
        book.lock().unwrap().apply(&grant(6));
        assert!(streams.authorized_event("pixel", &touch(5)).is_none());
        assert!(streams.authorized_event("pixel", &touch(6)).is_some());
        assert!(streams.authorized_event("pixel", "not json").is_none());

        // A paste over the bound is refused whole, never cut.
        let paste = |chars: usize| {
            format!(
                r#"{{"type":"input","fencing_token":"6","event":{{"kind":"paste","text":"{}"}}}}"#,
                "é".repeat(chars)
            )
        };
        assert!(streams.authorized_event("pixel", &paste(5000)).is_some());
        assert!(streams.authorized_event("pixel", &paste(5001)).is_none());
    }

    #[test]
    fn gives_each_ios_device_its_own_runner_ports() {
        let streams = streams(Arc::new(Mutex::new(LeaseBook::default())));
        assert_eq!(streams.ios_port("a"), 8200);
        assert_eq!(streams.ios_port("b"), 8202);
        assert_eq!(streams.ios_port("a"), 8200);
    }
}
