//! scrcpy-server sessions on an Android device: H.264 video out and touch/key/text in for
//! streams, and audio-only sessions for call-audio checks (ADR-0017). Speaks the scrcpy 5.0.1
//! socket protocol; the server jar is embedded (see vendor/README.md).

use crate::process_tree::ProcessTree;
use anyhow::{bail, Context, Result};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio::time::{sleep, timeout, Instant};
use tracing::{debug, info, warn};

const SERVER_JAR: &[u8] = include_bytes!("../vendor/scrcpy-server-5.0.1.jar");
const SERVER_VERSION: &str = "5.0.1";

// Packet header flags in the scrcpy 3.x+ layout (the top bits of the 8-byte pts field).
const PACKET_FLAG_SESSION: u64 = 1 << 63;
const PACKET_FLAG_CONFIG: u64 = 1 << 62;
const PACKET_FLAG_KEY_FRAME: u64 = 1 << 61;
const PTS_MASK: u64 = PACKET_FLAG_KEY_FRAME - 1;

/// Video codec id scrcpy sends for `video_codec=h264`, the only codec the Hub relays.
const VIDEO_CODEC_H264: u32 = 0x6832_3634;
/// How long a started server gets to accept its first connection. Under the recorder's 25 s
/// start timeout and the Hub's 45 s stream open timeout, so the Node answers before either.
const READY_TIMEOUT: Duration = Duration::from_secs(20);
/// The control socket is opened once the server listens, so it connects at once or not at all.
const CONTROL_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// Audio codec id scrcpy sends for `audio_codec=raw` (16-bit little-endian PCM, 48 kHz stereo).
const AUDIO_CODEC_RAW: u32 = 0x0072_6177;
pub const AUDIO_SAMPLE_RATE: u32 = 48_000;
pub const AUDIO_CHANNELS: u16 = 2;
const DEVICE_JAR: &str = "/data/local/tmp/xenon-scrcpy-server.jar";

// Android MotionEvent actions, as scrcpy expects them.
pub const ACTION_DOWN: u8 = 0;
pub const ACTION_UP: u8 = 1;
pub const ACTION_MOVE: u8 = 2;

pub struct Frame {
    /// Codec configuration (SPS/PPS) rather than a picture.
    pub config: bool,
    pub keyframe: bool,
    pub pts_us: u64,
    pub data: Vec<u8>,
}

pub struct Session {
    /// Taken by the stream's frame reader; see `stream.rs`.
    pub video: Option<TcpStream>,
    /// Taken by the stream, which writes input to it.
    pub control: Option<TcpStream>,
    pub width: u32,
    pub height: u32,
    // Dropping this ends the server (and its helpers) and removes the forward, also when the
    // Node is killed outright. Boxed: two process handles would make every stream source large.
    _cleanup: Box<(ProcessTree, ScrcpyForward)>,
}

/// How long the server's `adb shell` gets after SIGTERM. Ending the host's `adb shell` ends the
/// server on the device, including one still waiting for its first connection.
const SERVER_STOP_GRACE: Duration = Duration::from_secs(2);

/// Waits for the Node to close stdin, then removes the forward `$3` from device `$2` with adb
/// `$1`. Like the process tree's watchdog, it ignores the signals a terminal or service manager
/// sends while it waits, so it outlives a Node that is killed; adb itself (and an adb server it
/// may start) gets the default signal handling back.
#[cfg(unix)]
const FORWARD_GUARD: &str = r#"trap '' INT TERM HUP
read -r _ || :
trap - INT TERM HUP
exec "$1" -s "$2" forward --remove "$3""#;

/// Removes an adb port forward when dropped, or when the Node exits however it does. The adb
/// server outlives the Node and keeps the forward, holding a host port (constitution rule 14).
pub(crate) struct ForwardGuard {
    #[cfg(unix)]
    trigger: Option<tokio::process::ChildStdin>,
    #[cfg(unix)]
    _guard: tokio::process::Child,
    #[cfg(not(unix))]
    remove: (String, String, String),
}

impl ForwardGuard {
    pub(crate) fn new(adb: &str, serial: &str, forward: &str) -> Result<ForwardGuard> {
        #[cfg(unix)]
        {
            let mut guard = Command::new("/bin/sh")
                .args([
                    "-c",
                    FORWARD_GUARD,
                    "xenon-forward-guard",
                    adb,
                    serial,
                    forward,
                ])
                // A pipe, so its write end is close-on-exec and only this process holds it.
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                // Out of the Node's group, so a Ctrl-C to the Node does not reach it.
                .process_group(0)
                .spawn()
                .context("starting the port forward guard")?;
            let trigger = guard.stdin.take();
            Ok(ForwardGuard {
                trigger,
                _guard: guard,
            })
        }
        #[cfg(not(unix))]
        Ok(ForwardGuard {
            remove: (adb.into(), serial.into(), forward.into()),
        })
    }
}

impl Drop for ForwardGuard {
    fn drop(&mut self) {
        // Closing the pipe is the signal; the guard removes the forward on its own. Tokio reaps
        // it once it exits.
        #[cfg(unix)]
        drop(self.trigger.take());
        #[cfg(not(unix))]
        {
            let (adb, serial, forward) = &self.remove;
            let _ = std::process::Command::new(adb)
                .args(["-s", serial, "forward", "--remove", forward])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
}

/// The remote ends (`localabstract:scrcpy_<scid>`) of the scrcpy forwards this Node holds open.
/// Lease cleanup removes every other scrcpy forward of the device (ADR-0013).
fn live_forwards() -> &'static Mutex<HashSet<String>> {
    static LIVE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    LIVE.get_or_init(Default::default)
}

/// Whether `remote` is the remote end of a scrcpy forward this Node holds open now.
pub fn is_live_forward(remote: &str) -> bool {
    live_forwards().lock().unwrap().contains(remote)
}

/// Marks a remote as live from before its forward exists until it is dropped, so a cleanup
/// never removes the forward a starting server is about to be reached through.
pub(crate) struct LiveForward(String);

impl LiveForward {
    pub(crate) fn register(remote: &str) -> LiveForward {
        live_forwards().lock().unwrap().insert(remote.to_string());
        LiveForward(remote.to_string())
    }
}

impl Drop for LiveForward {
    fn drop(&mut self) {
        live_forwards().lock().unwrap().remove(&self.0);
    }
}

/// Where this Node writes down the scrcpy forwards it holds (`serial local remote` per line),
/// set once at start. The forward guard removes a forward even when the Node is killed, but not
/// when the guard is killed with it (a service manager ending the whole group); the next start
/// removes what is still written here, and nothing it did not write.
static RECORDS: OnceLock<PathBuf> = OnceLock::new();
static RECORDS_LOCK: Mutex<()> = Mutex::new(());

/// One forward written down in a records file while it is held.
struct RecordedForward {
    path: PathBuf,
    line: String,
}

impl RecordedForward {
    fn new(serial: &str, local: &str, remote: &str) -> Option<RecordedForward> {
        RecordedForward::at(RECORDS.get()?, serial, local, remote)
    }

    fn at(path: &Path, serial: &str, local: &str, remote: &str) -> Option<RecordedForward> {
        let line = format!("{serial} {local} {remote}");
        let _held = RECORDS_LOCK.lock().unwrap();
        let appended = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .and_then(|mut f| std::io::Write::write_all(&mut f, format!("{line}\n").as_bytes()));
        if let Err(e) = appended {
            warn!(error = %e, "could not record a scrcpy forward");
            return None;
        }
        Some(RecordedForward {
            path: path.to_path_buf(),
            line,
        })
    }
}

impl Drop for RecordedForward {
    fn drop(&mut self) {
        let _held = RECORDS_LOCK.lock().unwrap();
        let Ok(text) = std::fs::read_to_string(&self.path) else {
            return;
        };
        let mut dropped = false;
        let kept: String = text
            .lines()
            .filter(|l| {
                let this = !dropped && *l == self.line;
                dropped |= this;
                !this
            })
            .map(|l| format!("{l}\n"))
            .collect();
        let _ = std::fs::write(&self.path, kept);
    }
}

/// What a scrcpy session holds for its forward: the guard that removes it, its place in the live
/// set and its line in the records. Fields drop in order: the guard starts removing the forward
/// before the session stops counting as live.
pub(crate) struct ScrcpyForward {
    _guard: ForwardGuard,
    _record: Option<RecordedForward>,
    _live: LiveForward,
}

fn stale_records_path(path: &Path) -> PathBuf {
    path.with_extension("scrcpy-forwards.stale")
}

/// Set the records an earlier run left aside in the stale file (after any an earlier sweep could
/// not finish) and empty `path` for this run. `None` when they cannot be kept: then `path` is left
/// as it is for the next start, and this run writes nothing down.
fn take_old_records(path: &Path) -> Option<String> {
    let stale = stale_records_path(path);
    let mut old = std::fs::read_to_string(&stale).unwrap_or_default();
    old.push_str(&std::fs::read_to_string(path).unwrap_or_default());
    if old.trim().is_empty() {
        let _ = std::fs::remove_file(&stale);
        let _ = std::fs::remove_file(path);
        return Some(String::new());
    }
    if let Err(e) = std::fs::write(&stale, &old) {
        warn!(error = %e, "could not keep the old scrcpy forward records");
        return None;
    }
    let _ = std::fs::remove_file(path);
    Some(old)
}

/// At the Node's start: write down this run's forwards in `path`, and remove in the background
/// what an earlier run left written there and adb still holds exactly (device, port and remote
/// end; a port alone may have been reused). Never blocks the start: an adb that cannot be reached
/// keeps the old records for the next start.
pub fn start_forward_records(adb: &str, path: &Path) {
    let Some(old) = take_old_records(path) else {
        return;
    };
    if RECORDS.set(path.to_path_buf()).is_err() || old.is_empty() {
        return;
    }
    let stale = stale_records_path(path);
    let adb = adb.to_string();
    tokio::spawn(async move {
        match sweep_forwards(&adb, &old).await {
            Ok((removed, left)) => {
                if removed > 0 {
                    info!(removed, "removed scrcpy forwards an earlier run left");
                }
                if left.is_empty() {
                    let _ = std::fs::remove_file(&stale);
                } else {
                    let _ = std::fs::write(&stale, left);
                }
            }
            Err(e) => {
                warn!(error = %e, "could not sweep old scrcpy forwards; kept for the next start")
            }
        }
    });
}

/// Remove the recorded forwards adb still lists exactly. Answers how many it removed and the
/// records still listed afterwards (to try again at the next start).
async fn sweep_forwards(adb_path: &str, records: &str) -> Result<(usize, String)> {
    let list = |adb_path: String| async move {
        let output = timeout(
            Duration::from_secs(20),
            Command::new(&adb_path)
                .args(["forward", "--list"])
                .stdin(Stdio::null())
                .output(),
        )
        .await
        .context("adb forward --list timed out")??;
        if !output.status.success() {
            bail!("adb forward --list failed");
        }
        Ok::<HashSet<String>, anyhow::Error>(
            String::from_utf8_lossy(&output.stdout)
                .lines()
                .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
                .collect(),
        )
    };
    let wanted: Vec<&str> = records
        .lines()
        .map(str::trim)
        .filter(|l| l.split_whitespace().count() == 3 && l.contains(" localabstract:scrcpy_"))
        .collect();
    let held = list(adb_path.to_string()).await?;
    let mut removed = 0;
    for line in wanted.iter().filter(|l| held.contains(**l)) {
        let mut parts = line.split_whitespace();
        let (Some(serial), Some(local)) = (parts.next(), parts.next()) else {
            continue;
        };
        if adb(adb_path, serial, &["forward", "--remove", local])
            .await
            .is_ok()
        {
            removed += 1;
        }
    }
    let held = list(adb_path.to_string()).await?;
    let left: String = wanted
        .iter()
        .filter(|l| held.contains(**l))
        .map(|l| format!("{l}\n"))
        .collect();
    Ok((removed, left))
}

/// Write the embedded server jar to a host temp file once, and return its path.
fn host_jar() -> Result<PathBuf> {
    let path = std::env::temp_dir().join(format!("xenon-scrcpy-server-{SERVER_VERSION}.jar"));
    let current = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    if current != SERVER_JAR.len() as u64 {
        let tmp = path.with_extension("jar.tmp");
        std::fs::write(&tmp, SERVER_JAR)?;
        std::fs::rename(&tmp, &path)?;
    }
    Ok(path)
}

async fn adb(adb: &str, serial: &str, args: &[&str]) -> Result<String> {
    let output = timeout(
        Duration::from_secs(20),
        Command::new(adb)
            .arg("-s")
            .arg(serial)
            .args(args)
            .stdin(Stdio::null())
            .output(),
    )
    .await
    .context("adb timed out")??;
    if !output.status.success() {
        bail!(
            "adb {:?}: {}",
            args,
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Launch scrcpy-server with `options` and forward its abstract socket to a local port.
async fn launch(
    adb_path: &str,
    serial: &str,
    options: &[String],
) -> Result<(ProcessTree, u16, ScrcpyForward)> {
    let jar = host_jar()?;
    push(adb_path, serial, &jar).await?;

    // A per-session id gives each run its own abstract socket name on the device.
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH)?.subsec_nanos();
    let scid = format!("{:08x}", nanos & 0x7fff_ffff);

    let mut command = Command::new(adb_path);
    command
        .args(["-s", serial, "shell"])
        .arg(format!("CLASSPATH={DEVICE_JAR}"))
        .args([
            "app_process",
            "/",
            "com.genymobile.scrcpy.Server",
            SERVER_VERSION,
        ])
        .arg(format!("scid={scid}"))
        .args([
            "tunnel_forward=true",
            "send_device_meta=false",
            "send_dummy_byte=true",
        ])
        .args(options)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        // scrcpy writes its warnings and errors (an encoder that failed, an exception) here.
        .stderr(Stdio::piped());
    let mut server =
        ProcessTree::spawn(command, SERVER_STOP_GRACE).context("starting scrcpy-server")?;
    if let Some(out) = server.take_stdout() {
        let serial = serial.to_string();
        tokio::spawn(async move {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                debug!(serial, "scrcpy: {line}");
            }
        });
    }
    if let Some(err) = server.take_stderr() {
        let serial = serial.to_string();
        tokio::spawn(async move {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                warn!(serial, "scrcpy: {line}");
            }
        });
    }

    let remote = format!("localabstract:scrcpy_{scid}");
    // Live before it exists, so a cleanup running now leaves it alone.
    let live = LiveForward::register(&remote);
    let port: u16 = adb(adb_path, serial, &["forward", "tcp:0", &remote])
        .await?
        .parse()
        .context("reading the forwarded port")?;
    let local = format!("tcp:{port}");
    // Written down before the guard, so a forward is never held unrecorded.
    let record = RecordedForward::new(serial, &local, &remote);
    let guard = match ForwardGuard::new(adb_path, serial, &local) {
        Ok(guard) => guard,
        Err(e) => {
            // No guard will remove it: do it now, while the record still names it.
            let _ = adb(adb_path, serial, &["forward", "--remove", &local]).await;
            return Err(e);
        }
    };
    let forward = ScrcpyForward {
        _guard: guard,
        _record: record,
        _live: live,
    };
    Ok((server, port, forward))
}

/// Connect to the first socket. adb accepts the TCP connection before the server listens and
/// then drops it, so readiness is the dummy byte the server writes on its first socket. Gives up
/// at once when the server has already exited (a crash at start, a refused option), and after
/// `READY_TIMEOUT` however the connection attempts end.
async fn first_socket(port: u16, server: &mut ProcessTree) -> Result<TcpStream> {
    let deadline = Instant::now() + READY_TIMEOUT;
    loop {
        if server.has_exited() {
            bail!(
                "scrcpy-server exited before it was ready ({})",
                server
                    .exit_status()
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| "no status".into())
            );
        }
        if let Ok(Ok(mut stream)) = timeout(
            Duration::from_secs(1),
            TcpStream::connect(("127.0.0.1", port)),
        )
        .await
        {
            let mut dummy = [0u8; 1];
            if let Ok(Ok(_)) =
                timeout(Duration::from_millis(500), stream.read_exact(&mut dummy)).await
            {
                return Ok(stream);
            }
        }
        if Instant::now() >= deadline {
            bail!("scrcpy-server did not become ready within {READY_TIMEOUT:?}");
        }
        sleep(Duration::from_millis(100)).await;
    }
}

/// Start scrcpy-server on the device and connect to its video and control sockets. With no
/// `video_bit_rate` the encoder runs at scrcpy's default (8 Mbps).
pub async fn start(
    adb_path: &str,
    serial: &str,
    max_size: u32,
    video_bit_rate: Option<u32>,
) -> Result<Session> {
    let options = video_options(max_size, video_bit_rate);
    let (mut server, port, forward) = launch(adb_path, serial, &options).await?;
    // From here an early return drops the server and the forward guard, which clean up.
    let mut video = first_socket(port, &mut server).await?;
    // Sockets are assigned in connection order: video first, control second.
    let control = timeout(
        CONTROL_CONNECT_TIMEOUT,
        TcpStream::connect(("127.0.0.1", port)),
    )
    .await
    .context("connecting to the scrcpy control socket timed out")?
    .context("connecting to the scrcpy control socket")?;
    video.set_nodelay(true)?;
    control.set_nodelay(true)?;

    // Stream metadata: the codec id, then a session packet with the frame size.
    let mut codec = [0u8; 4];
    timeout(Duration::from_secs(10), video.read_exact(&mut codec))
        .await
        .context("no video metadata")??;
    match u32::from_be_bytes(codec) {
        VIDEO_CODEC_H264 => {}
        // 0: the device disabled video; 1: the encoder could not be configured.
        0 => bail!("the device refused to capture its screen"),
        1 => bail!("scrcpy could not configure the H.264 encoder"),
        other => bail!("unexpected video codec id {other:#010x}"),
    }
    let (width, height) = match timeout(Duration::from_secs(10), read_packet(&mut video))
        .await
        .context("no video session metadata")??
    {
        Packet::Session { width, height } => (width, height),
        Packet::Frame(_) => bail!("scrcpy sent a frame before the session metadata"),
    };

    Ok(Session {
        video: Some(video),
        control: Some(control),
        width,
        height,
        _cleanup: Box::new((server, forward)),
    })
}

/// The server options of a video session (live view or a recording).
fn video_options(max_size: u32, video_bit_rate: Option<u32>) -> Vec<String> {
    let mut options = vec![
        "audio=false".to_string(),
        "control=true".to_string(),
        // Said outright: the Node reads and the Hub relays H.264 only.
        "video_codec=h264".to_string(),
        format!("max_size={max_size}"),
        "max_fps=60".to_string(),
        "clipboard_autosync=false".to_string(),
    ];
    match video_bit_rate {
        Some(rate) => options.push(format!("video_bit_rate={rate}")),
        // A live view (no bit rate of its own): tell Android the user is active, so the screen
        // does not dim or sleep under whoever is watching. No setting changes, and nothing to put
        // back. Not for a recording, which must not change what a test sees.
        None => options.push("keep_active=true".to_string()),
    }
    options
}

/// An audio-only scrcpy session (no video, no control): raw PCM packets from one source.
pub struct AudioSession {
    pub socket: TcpStream,
    pub source: String,
    _cleanup: Box<(ProcessTree, ScrcpyForward)>,
}

/// How an audio start ended.
pub enum AudioStart {
    /// The server opened the source: its codec header arrived. `voice-call-downlink` sends no
    /// samples until the downlink carries audio, so the header, not a sample, is the signal.
    Live(Box<AudioSession>),
    /// The server refused the source (Android < 11, `playback` < 13, or capture failed to start).
    Refused,
}

/// Start an audio-only capture of `source` (a scrcpy `--audio-source` name). Fails when the
/// server does not answer within `wait`: scrcpy sometimes hangs at start (ADR-0017), which is
/// neither "refused" nor "live", so callers retry.
pub async fn start_audio(
    adb_path: &str,
    serial: &str,
    source: &str,
    wait: Duration,
) -> Result<AudioStart> {
    let mut options = vec![
        "video=false".to_string(),
        "audio=true".to_string(),
        "control=false".to_string(),
        "audio_codec=raw".to_string(),
        format!("audio_source={source}"),
    ];
    // Keep the device's own playback audible while capturing it (Android 13+, playback only);
    // without it the capture silences the phone.
    if source == "playback" {
        options.push("audio_dup=true".to_string());
    }
    let (mut server, port, forward) = launch(adb_path, serial, &options).await?;
    let socket = first_socket(port, &mut server).await?;
    let mut session = AudioSession {
        socket,
        source: source.to_string(),
        _cleanup: Box::new((server, forward)),
    };
    let mut codec = [0u8; 4];
    timeout(wait, session.socket.read_exact(&mut codec))
        .await
        .with_context(|| format!("scrcpy did not start audio source {source} within {wait:?}"))?
        .with_context(|| format!("scrcpy closed before opening audio source {source}"))?;
    Ok(match u32::from_be_bytes(codec) {
        AUDIO_CODEC_RAW => AudioStart::Live(Box::new(session)),
        // 0: the device disabled audio; 1: a configuration error. Both mean "not here".
        0 | 1 => AudioStart::Refused,
        other => bail!("unexpected audio codec id {other:#010x}"),
    })
}

/// One lock per device, so two servers starting at once (the audio probe on attach and a
/// stream, say) never both find the jar missing and push it over each other.
fn push_lock(serial: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .entry(serial.to_string())
        .or_default()
        .clone()
}

async fn push(adb_path: &str, serial: &str, jar: &Path) -> Result<()> {
    let lock = push_lock(serial);
    let _held = lock.lock().await;
    // Streams and audio captures can run at once on a device; never rewrite the jar under a
    // running server when the device already holds this one.
    let size = adb(adb_path, serial, &["shell", "stat", "-c", "%s", DEVICE_JAR])
        .await
        .unwrap_or_default();
    if size.trim() == SERVER_JAR.len().to_string() {
        return Ok(());
    }
    let jar = jar.to_str().context("temp path is not UTF-8")?;
    adb(adb_path, serial, &["push", jar, DEVICE_JAR])
        .await
        .context("pushing scrcpy-server")?;
    Ok(())
}

/// One packet of a scrcpy 3.x+ stream.
pub enum Packet {
    /// The video size changed (sent first, and again after a rotation or display change).
    Session {
        width: u32,
        height: u32,
    },
    Frame(Frame),
}

/// Read one scrcpy 3.x+ packet: 8-byte pts with flag bits, then either a 4-byte length and the
/// payload, or (session packets) the height in that place and no payload.
pub async fn read_packet<R: tokio::io::AsyncRead + Unpin>(stream: &mut R) -> Result<Packet> {
    let mut header = [0u8; 12];
    stream
        .read_exact(&mut header)
        .await
        .context("scrcpy socket closed")?;
    let raw = u64::from_be_bytes(header[0..8].try_into()?);
    if raw & PACKET_FLAG_SESSION != 0 {
        // flags (u32, top bit set) | width (u32) | height (u32)
        return Ok(Packet::Session {
            width: u32::from_be_bytes(header[4..8].try_into()?),
            height: u32::from_be_bytes(header[8..12].try_into()?),
        });
    }
    let len = u32::from_be_bytes(header[8..12].try_into()?) as usize;
    if len > 16 * 1024 * 1024 {
        bail!("implausible packet size {len}");
    }
    let mut data = vec![0u8; len];
    stream.read_exact(&mut data).await?;
    Ok(Packet::Frame(Frame {
        config: raw & PACKET_FLAG_CONFIG != 0,
        keyframe: raw & PACKET_FLAG_KEY_FRAME != 0,
        pts_us: raw & PTS_MASK,
        data,
    }))
}

/// Read one frame in the layout the iOS capture helper writes (scrcpy 2.x's: config is bit 63,
/// keyframe bit 62, then a 4-byte length and the payload).
pub async fn read_frame<R: tokio::io::AsyncRead + Unpin>(video: &mut R) -> Result<Frame> {
    let mut header = [0u8; 12];
    video
        .read_exact(&mut header)
        .await
        .context("video socket closed")?;
    let raw = u64::from_be_bytes(header[0..8].try_into()?);
    let len = u32::from_be_bytes(header[8..12].try_into()?) as usize;
    if len > 16 * 1024 * 1024 {
        bail!("implausible frame size {len}");
    }
    let mut data = vec![0u8; len];
    video.read_exact(&mut data).await?;
    Ok(Frame {
        config: raw >> 63 == 1,
        keyframe: (raw >> 62) & 1 == 1,
        pts_us: raw & ((1 << 62) - 1),
        data,
    })
}

pub fn touch(action: u8, x: i32, y: i32, width: u16, height: u16) -> Vec<u8> {
    let mut m = Vec::with_capacity(32);
    m.push(2); // inject touch event
    m.push(action);
    m.extend_from_slice(&(-2i64).to_be_bytes()); // scrcpy's generic finger pointer id
    m.extend_from_slice(&x.to_be_bytes());
    m.extend_from_slice(&y.to_be_bytes());
    m.extend_from_slice(&width.to_be_bytes());
    m.extend_from_slice(&height.to_be_bytes());
    let pressure: u16 = if action == ACTION_UP { 0 } else { 0xffff };
    m.extend_from_slice(&pressure.to_be_bytes());
    m.extend_from_slice(&0u32.to_be_bytes()); // action button
    m.extend_from_slice(&0u32.to_be_bytes()); // buttons
    m
}

/// Key down then key up.
pub fn key_press(keycode: u32) -> Vec<u8> {
    let mut m = Vec::with_capacity(28);
    for action in [ACTION_DOWN, ACTION_UP] {
        m.push(0); // inject keycode
        m.push(action);
        m.extend_from_slice(&keycode.to_be_bytes());
        m.extend_from_slice(&0u32.to_be_bytes()); // repeat
        m.extend_from_slice(&0u32.to_be_bytes()); // meta state
    }
    m
}

/// A mouse-wheel scroll at a point, `h` right and `v` up, at most 16 notches each way: scrcpy
/// reads each as 16-bit fixed point in [-1, 1] and multiplies by 16.
pub fn scroll(x: i32, y: i32, width: u16, height: u16, h: f64, v: f64) -> Vec<u8> {
    // A float cast saturates, so a full turn lands on the ends of i16.
    let fixed = |units: f64| ((units / 16.0) * 32768.0) as i16;
    let mut m = Vec::with_capacity(21);
    m.push(3); // inject scroll event
    m.extend_from_slice(&x.to_be_bytes());
    m.extend_from_slice(&y.to_be_bytes());
    m.extend_from_slice(&width.to_be_bytes());
    m.extend_from_slice(&height.to_be_bytes());
    m.extend_from_slice(&fixed(h).to_be_bytes());
    m.extend_from_slice(&fixed(v).to_be_bytes());
    m.extend_from_slice(&0u32.to_be_bytes()); // buttons
    m
}

/// Put `text` on the device's clipboard and, with `paste`, press the paste key (Android 7 and
/// later). With a `sequence` other than 0 the server acknowledges it.
pub fn set_clipboard(sequence: u64, text: &str, paste: bool) -> Vec<u8> {
    let mut m = Vec::with_capacity(14 + text.len());
    m.push(9); // set clipboard
    m.extend_from_slice(&sequence.to_be_bytes());
    m.push(paste as u8);
    m.extend_from_slice(&(text.len() as u32).to_be_bytes());
    m.extend_from_slice(text.as_bytes());
    m
}

/// Ask for the device's clipboard, without pressing copy first.
pub fn get_clipboard() -> Vec<u8> {
    vec![8, 0]
}

const CLEAR_SEQUENCE: u64 = 1;
/// Written over what a session copied or pasted. Not the empty string: a Galaxy S9+ read back empty and still
/// pasted the old text.
const OVERWRITE: &str = " ";

/// How long the server may take to read the clipboard back; it answers at once when it can.
const READ_BACK_TIMEOUT: Duration = Duration::from_secs(4);

/// How a clipboard was cleared.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cleared {
    /// The overwrite was read back.
    ReadBack,
    /// Written, but not read back: Android lets nothing read the clipboard of a locked device.
    WhileLocked,
}

/// Overwrite the clipboard over a control socket and read it back; `false` when the server did not
/// answer the read within `limit`. It acknowledges a set whether or not it worked, so only the
/// overwrite read back proves it.
async fn confirm_cleared<S>(control: &mut S, limit: Duration) -> Result<bool>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    use tokio::io::AsyncWriteExt;
    control
        .write_all(&set_clipboard(CLEAR_SEQUENCE, OVERWRITE, false))
        .await?;
    control.write_all(&get_clipboard()).await?;
    // Device messages: 1 = clipboard acknowledged (u64), 0 = clipboard (u32 length, text).
    let mut ack = [0u8; 9];
    control
        .read_exact(&mut ack)
        .await
        .context("no acknowledgement of the clipboard")?;
    if ack[0] != 1 || ack[1..] != CLEAR_SEQUENCE.to_be_bytes() {
        bail!("unexpected answer to clearing the clipboard");
    }
    let mut reply = [0u8; 5];
    let Ok(read) = timeout(limit, control.read_exact(&mut reply)).await else {
        return Ok(false);
    };
    read.context("the clipboard was not read back")?;
    if reply[0] != 0 {
        bail!("unexpected answer to reading the clipboard");
    }
    // At most as many bytes as the overwrite are read: the rest may be what someone pasted.
    let mut text = [0u8; OVERWRITE.len()];
    let length = u32::from_be_bytes(reply[1..].try_into()?) as usize;
    if length == OVERWRITE.len() {
        control
            .read_exact(&mut text)
            .await
            .context("the clipboard was not read back")?;
    }
    if text != OVERWRITE.as_bytes() {
        bail!("the clipboard was not overwritten");
    }
    Ok(true)
}

/// Whether `dumpsys trust` says the device is locked for the user in front.
fn locked(trust: &str) -> bool {
    trust
        .lines()
        .any(|l| l.contains("(current)") && l.contains("deviceLocked=1"))
}

/// Overwrite the device's clipboard through a control-only scrcpy session. It neither wakes the
/// screen nor changes a setting. A device that gives no read-back must say it is locked: there the
/// write still takes (an Android 13 emulator with a PIN held only the overwrite once unlocked).
pub async fn clear_clipboard(adb_path: &str, serial: &str) -> Result<Cleared> {
    let options = [
        "video=false",
        "audio=false",
        "control=true",
        "clipboard_autosync=false",
        "power_on=false",
        "cleanup=false",
    ]
    .map(String::from);
    let (mut server, port, _forward) = launch(adb_path, serial, &options).await?;
    // With neither video nor audio, the first socket is the control socket.
    let mut control = first_socket(port, &mut server).await?;
    let read_back = timeout(
        Duration::from_secs(10),
        confirm_cleared(&mut control, READ_BACK_TIMEOUT),
    )
    .await
    .context("clearing the clipboard timed out")??;
    if read_back {
        return Ok(Cleared::ReadBack);
    }
    let trust = adb(adb_path, serial, &["shell", "dumpsys", "trust"]).await?;
    if !locked(&trust) {
        bail!("the clipboard was not read back");
    }
    Ok(Cleared::WhileLocked)
}

/// Ask the server to restart its encoder (`RESET_VIDEO`, no payload). It answers with a new
/// session packet, a new codec config and a keyframe, so a viewer that joined mid-group can
/// start decoding. Every decoder on the stream resets, so callers rate-limit it.
pub fn reset_video() -> Vec<u8> {
    vec![17]
}

pub fn text(text: &str) -> Vec<u8> {
    let mut m = vec![1]; // inject text
    m.extend_from_slice(&(text.len() as u32).to_be_bytes());
    m.extend_from_slice(text.as_bytes());
    m
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_control_messages_in_the_scrcpy_layout() {
        let t = touch(ACTION_MOVE, 100, 200, 576, 1280);
        assert_eq!(t.len(), 32);
        assert_eq!(&t[..2], &[2, ACTION_MOVE]);
        assert_eq!(&t[10..14], &100i32.to_be_bytes());
        assert_eq!(&t[18..20], &576u16.to_be_bytes());
        assert_eq!(&t[22..24], &[0xff, 0xff]);
        assert_eq!(&touch(ACTION_UP, 0, 0, 1, 1)[22..24], &[0, 0]);

        let k = key_press(3);
        assert_eq!(k.len(), 28);
        assert_eq!(&k[..6], &[0, ACTION_DOWN, 0, 0, 0, 3]);
        assert_eq!(&k[14..16], &[0, ACTION_UP]);

        assert_eq!(text("hi"), vec![1, 0, 0, 0, 2, b'h', b'i']);
        // scrcpy 5.0.1 parseInjectScrollEvent: position, screen size, two i16 fixed-point
        // values the server multiplies by 16, then the buttons.
        let s = scroll(10, 20, 576, 1280, 1.0, -2.0);
        assert_eq!(s.len(), 21);
        assert_eq!(s[0], 3);
        assert_eq!(&s[1..5], &10i32.to_be_bytes());
        assert_eq!(&s[5..9], &20i32.to_be_bytes());
        assert_eq!(&s[9..13], &[0x02, 0x40, 0x05, 0x00]);
        assert_eq!(&s[13..15], &2048i16.to_be_bytes());
        assert_eq!(&s[15..17], &(-4096i16).to_be_bytes());
        assert_eq!(&s[17..], &[0, 0, 0, 0]);
        let full = scroll(0, 0, 1, 1, 99.0, -99.0);
        assert_eq!(&full[13..15], &i16::MAX.to_be_bytes());
        assert_eq!(&full[15..17], &i16::MIN.to_be_bytes());
        // parseSetClipboard: sequence, paste flag, length, text. parseGetClipboard: copy key.
        assert_eq!(
            set_clipboard(0, "hé", true),
            [&[9u8][..], &[0; 8], &[1], &[0, 0, 0, 3], "hé".as_bytes()].concat()
        );
        assert_eq!(
            set_clipboard(7, "", false)[..10],
            [9, 0, 0, 0, 0, 0, 0, 0, 7, 0]
        );
        assert_eq!(get_clipboard(), vec![8, 0]);
        // TYPE_RESET_VIDEO in scrcpy 5.0.1's ControlMessage, read with no payload.
        assert_eq!(reset_video(), vec![17]);
    }

    /// Play the server's side: take the Node's two messages and answer `replies`.
    async fn confirm_against(replies: &[u8]) -> Result<Vec<u8>> {
        let (read_back, sent) = answered(replies, false).await?;
        assert!(read_back);
        Ok(sent)
    }

    /// Whether the overwrite was read back, and what the Node sent. With `open` the server keeps
    /// the socket after its replies, as a real one does.
    async fn answered(replies: &[u8], open: bool) -> Result<(bool, Vec<u8>)> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut node, mut server) = tokio::io::duplex(256);
        let replies = replies.to_vec();
        let answer = tokio::spawn(async move {
            let mut sent = vec![0u8; set_clipboard(CLEAR_SEQUENCE, " ", false).len() + 2];
            server.read_exact(&mut sent).await.unwrap();
            server.write_all(&replies).await.unwrap();
            (sent, open.then_some(server))
        });
        let result = confirm_cleared(&mut node, Duration::from_millis(50)).await;
        let (sent, _server) = answer.await.unwrap();
        assert_eq!(sent[sent.len() - 2..], get_clipboard()[..]);
        result.map(|read_back| (read_back, sent))
    }

    /// What a device locked with a PIN does: it takes the write and never answers the read.
    #[tokio::test]
    async fn a_clipboard_that_cannot_be_read_is_not_called_read_back() {
        let ack = [&[1u8][..], &CLEAR_SEQUENCE.to_be_bytes()].concat();
        let (read_back, _) = answered(&ack, true).await.unwrap();
        assert!(!read_back);
    }

    #[test]
    fn only_the_user_in_front_makes_a_device_locked() {
        let user = |name: &str, current: &str, locked: u8| {
            format!(" User \"{name}\" (id=0, flags=0x13){current}: trusted=0, trustManaged=0, deviceLocked={locked}, strongAuthRequired=0x0\n")
        };
        let owner = |locked| user("Owner", " (current)", locked);
        assert!(locked(&owner(1)));
        assert!(!locked(&owner(0)));
        assert!(!locked(&(owner(0) + &user("Work", "", 1))));
        assert!(!locked(""));
    }

    /// The server's ACK says only that it handled the message, not that the clipboard changed
    /// (Controller.setClipboard), so the clipboard is read back. It is overwritten with a space,
    /// not emptied: a Galaxy S9+ went on pasting the old text after an empty one was written.
    #[tokio::test]
    async fn a_clipboard_is_cleared_only_when_the_overwrite_reads_back() {
        let ack = |n: u64| [&[1u8][..], &n.to_be_bytes()].concat();
        let ok = [ack(CLEAR_SEQUENCE), vec![0, 0, 0, 0, 1, b' ']].concat();
        let sent = confirm_against(&ok).await.unwrap();
        assert_eq!(
            sent[..sent.len() - 2],
            set_clipboard(CLEAR_SEQUENCE, " ", false)[..]
        );

        for kept in [&b"hi"[..], b"h", b""] {
            let reply = [
                ack(CLEAR_SEQUENCE),
                vec![0, 0, 0, 0, kept.len() as u8],
                kept.to_vec(),
            ]
            .concat();
            let error = confirm_against(&reply).await.unwrap_err().to_string();
            assert!(
                error.contains("not overwritten") && !error.contains("hi"),
                "{error}"
            );
        }

        let wrong = [ack(CLEAR_SEQUENCE + 1), vec![0, 0, 0, 0, 1, b' ']].concat();
        assert!(confirm_against(&wrong).await.is_err());
        // A closed socket after the ACK: nothing was read back.
        assert!(confirm_against(&ack(CLEAR_SEQUENCE)).await.is_err());
    }

    #[test]
    fn a_recording_names_its_bit_rate_and_live_view_keeps_the_default() {
        let recording = video_options(1280, Some(2_000_000));
        assert!(recording.contains(&"video_bit_rate=2000000".to_string()));
        assert!(recording.contains(&"max_size=1280".to_string()));
        assert!(recording.contains(&"video_codec=h264".to_string()));
        let live = video_options(1280, None);
        assert!(!live.iter().any(|o| o.starts_with("video_bit_rate=")));
        // Only a live view keeps the screen awake: a recording must not change what a test sees.
        assert!(live.contains(&"keep_active=true".to_string()));
        assert!(!recording.iter().any(|o| o.starts_with("keep_active")));
    }

    #[test]
    fn the_embedded_jar_is_the_pinned_server() {
        // A zip file, not a placeholder.
        assert_eq!(&SERVER_JAR[..2], b"PK");
        assert_eq!(SERVER_JAR.len(), 733_930);
    }

    #[tokio::test]
    async fn reads_session_and_media_packets_in_the_scrcpy_3_layout() {
        let mut bytes = Vec::new();
        // session packet: flags with the top bit, 1080 x 2400
        bytes.extend_from_slice(&0x8000_0000u32.to_be_bytes());
        bytes.extend_from_slice(&1080u32.to_be_bytes());
        bytes.extend_from_slice(&2400u32.to_be_bytes());
        // config packet, 2 bytes
        bytes.extend_from_slice(&PACKET_FLAG_CONFIG.to_be_bytes());
        bytes.extend_from_slice(&2u32.to_be_bytes());
        bytes.extend_from_slice(&[0, 1]);
        // keyframe at pts 33 333 us, 1 byte
        bytes.extend_from_slice(&(PACKET_FLAG_KEY_FRAME | 33_333).to_be_bytes());
        bytes.extend_from_slice(&1u32.to_be_bytes());
        bytes.push(9);
        let mut r = &bytes[..];
        assert!(matches!(
            read_packet(&mut r).await.unwrap(),
            Packet::Session {
                width: 1080,
                height: 2400
            }
        ));
        let Packet::Frame(config) = read_packet(&mut r).await.unwrap() else {
            panic!()
        };
        assert!(config.config && !config.keyframe);
        assert_eq!(config.data, vec![0, 1]);
        let Packet::Frame(key) = read_packet(&mut r).await.unwrap() else {
            panic!()
        };
        assert!(key.keyframe && !key.config);
        assert_eq!((key.pts_us, key.data), (33_333, vec![9]));
        assert!(read_packet(&mut r).await.is_err());
    }

    #[cfg(unix)]
    mod forward_guard {
        use super::super::ForwardGuard;
        use std::path::{Path, PathBuf};
        use std::process::Stdio;
        use std::time::{Duration, Instant};

        /// An `adb` that records its arguments in `calls` beside it.
        fn fake_adb(dir: &Path) -> PathBuf {
            let adb = dir.join("adb");
            let calls = dir.join("calls");
            crate::test_support::write_script(
                &adb,
                &format!("#!/bin/sh\necho \"$*\" >> '{}'\n", calls.display()),
            );
            adb
        }

        /// What `calls` holds once it ends with a whole line, or at `limit`: the shell creates
        /// the file before it writes the line, so a read in between sees it empty.
        async fn calls_within(dir: &Path, limit: Duration) -> String {
            let deadline = Instant::now() + limit;
            loop {
                // The fake adb may have created the file and not yet written its line: only a
                // whole line is an answer, else keep polling until the deadline.
                let text = std::fs::read_to_string(dir.join("calls")).unwrap_or_default();
                if text.ends_with('\n') || Instant::now() > deadline {
                    return text;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }

        #[tokio::test]
        async fn dropping_the_guard_removes_the_forward_once() {
            let dir = tempfile::tempdir().unwrap();
            let adb = fake_adb(dir.path());
            let guard = ForwardGuard::new(adb.to_str().unwrap(), "serial-1", "tcp:5555").unwrap();
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert_eq!(calls_within(dir.path(), Duration::ZERO).await, "");
            drop(guard);
            assert_eq!(
                calls_within(dir.path(), Duration::from_secs(10)).await,
                "-s serial-1 forward --remove tcp:5555\n"
            );
        }

        /// Run in a child copy of the test binary by the test below: hold a guard and wait to be
        /// killed with SIGKILL, so no code of ours runs at the end.
        #[test]
        fn forward_crash_helper() {
            let Ok(dir) = std::env::var("XENON_TEST_FORWARD_DIR") else {
                return;
            };
            let dir = PathBuf::from(dir);
            let runtime = tokio::runtime::Runtime::new().unwrap();
            runtime.block_on(async {
                let adb = dir.join("adb");
                let _guard = ForwardGuard::new(adb.to_str().unwrap(), "serial-1", "tcp:5555");
                std::fs::write(dir.join("ready"), "").unwrap();
                tokio::time::sleep(Duration::from_secs(300)).await;
            });
        }

        #[tokio::test]
        async fn a_node_killed_outright_still_removes_the_forward() {
            let dir = tempfile::tempdir().unwrap();
            fake_adb(dir.path());
            let mut node = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "scrcpy::tests::forward_guard::forward_crash_helper",
                    "--nocapture",
                ])
                .env("XENON_TEST_FORWARD_DIR", dir.path())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            while !dir.path().join("ready").exists() {
                assert!(Instant::now() < deadline, "the crash helper never started");
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            node.kill().unwrap(); // SIGKILL
            node.wait().unwrap();
            assert_eq!(
                calls_within(dir.path(), Duration::from_secs(10)).await,
                "-s serial-1 forward --remove tcp:5555\n"
            );
        }
    }

    /// What an earlier run wrote down is removed only where adb still holds exactly that
    /// forward: never a reused port with another remote end, never a forward it did not record.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_start_sweep_removes_only_recorded_forwards_adb_still_holds() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("calls.log");
        let removed = dir.path().join("removed");
        let adb = dir.path().join("adb");
        crate::test_support::write_script(
            &adb,
            &format!(
                r#"#!/bin/sh
echo "$@" >> "{log}"
case "$*" in
  *"forward --remove tcp:7001"*) touch "{removed}" ;;
  *"forward --list"*)
    if [ ! -f "{removed}" ]; then printf 'SER tcp:7001 localabstract:scrcpy_aa\n'; fi
    printf 'SER tcp:7002 localabstract:scrcpy_bb\nSER tcp:7004  localabstract:scrcpy_dd\nSER tcp:7005 localabstract:scrcpy_ee\n' ;;
esac
"#,
                log = log.display(),
                removed = removed.display()
            ),
        );
        let records = "SER tcp:7001 localabstract:scrcpy_aa\n\
                       SER tcp:7002 localabstract:scrcpy_zz\n\
                       SER tcp:7003 localabstract:scrcpy_cc\n\
                       SER tcp:7004 localabstract:scrcpy_dd\n";
        let (count, left) = sweep_forwards(adb.to_str().unwrap(), records)
            .await
            .unwrap();
        let calls = std::fs::read_to_string(&log).unwrap();
        assert!(calls.contains("-s SER forward --remove tcp:7001"));
        assert!(
            !calls.contains("tcp:7002"),
            "the port was reused for another remote end"
        );
        assert!(!calls.contains("tcp:7003"), "adb no longer holds it");
        assert!(!calls.contains("tcp:7005"), "this Node never recorded it");
        // adb's spacing is not part of the match.
        assert!(calls.contains("-s SER forward --remove tcp:7004"));
        assert_eq!(count, 2);
        // The fake adb keeps listing 7004, as an adb that refused the removal would.
        assert_eq!(left, "SER tcp:7004 localabstract:scrcpy_dd\n");
    }

    #[test]
    fn a_forward_is_live_from_its_registration_until_dropped() {
        let remote = "localabstract:scrcpy_livetest";
        assert!(!is_live_forward(remote));
        let live = LiveForward::register(remote);
        assert!(is_live_forward(remote));
        drop(live);
        assert!(!is_live_forward(remote));
    }

    #[test]
    fn a_held_forward_is_written_down_until_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.scrcpy-forwards");
        let a = RecordedForward::at(&path, "SER", "tcp:7001", "localabstract:scrcpy_aa").unwrap();
        let b = RecordedForward::at(&path, "SER", "tcp:7002", "localabstract:scrcpy_bb").unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "SER tcp:7001 localabstract:scrcpy_aa\nSER tcp:7002 localabstract:scrcpy_bb\n"
        );
        drop(a);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "SER tcp:7002 localabstract:scrcpy_bb\n"
        );
        drop(b);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "");
    }

    #[test]
    fn old_records_are_set_aside_at_start_and_kept_when_they_cannot_be() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.scrcpy-forwards");
        let stale = stale_records_path(&path);

        // Nothing earlier: an empty start.
        assert_eq!(take_old_records(&path).as_deref(), Some(""));

        // An unfinished sweep's records come before the last run's, and both move aside.
        std::fs::write(&stale, "SER tcp:1 localabstract:scrcpy_old\n").unwrap();
        std::fs::write(&path, "SER tcp:2 localabstract:scrcpy_last\n").unwrap();
        let old = take_old_records(&path).unwrap();
        assert_eq!(
            old,
            "SER tcp:1 localabstract:scrcpy_old\nSER tcp:2 localabstract:scrcpy_last\n"
        );
        assert_eq!(std::fs::read_to_string(&stale).unwrap(), old);
        assert!(!path.exists());

        // The stale file cannot be written: the records stay where they are.
        std::fs::remove_file(&stale).unwrap();
        std::fs::create_dir(&stale).unwrap();
        std::fs::write(&path, "SER tcp:3 localabstract:scrcpy_kept\n").unwrap();
        assert_eq!(take_old_records(&path), None);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "SER tcp:3 localabstract:scrcpy_kept\n"
        );
    }
}
