//! Private-network tunnels on the Node (docs/adr/0025-private-network-tunnels.md).
//!
//! For an Appium session that asks for one, the Node binds listeners on 127.0.0.1 and points the
//! Android phone at them with `adb reverse`: an HTTP proxy on a fixed device port, set as the
//! phone's global `http_proxy`, and the session's `localhost` ports. Every connection the phone
//! makes to them becomes a stream on one outbound WebSocket channel to the Hub, which relays it to
//! the tester's client; the client dials. **The Node never dials anything here**: no target is
//! ever connected from this host, so a phone cannot reach the Node's network through a tunnel.
//! A session that also captures its traffic (docs/adr/0034) puts the capture proxy behind the
//! phone's proxy port instead; through a tunnel, it opens its upstreams on the relay
//! ([`TunnelDialer`]), still to the tunnel's hosts only.
//!
//! What the Node changes on a phone is written to `<state>.net.json` before it is changed and put
//! back when the session ends, at the next Android `automation.start` and at Node start, so a
//! crash cannot leave a phone pointed at a listener that is not its session's. The capture CA's
//! mount over an emulator's trust store (`crate::emulator_ca`) is recorded and put back the same
//! way.

use crate::tls::HubSocket;
use anyhow::{anyhow, bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::Command as Process;
use tokio::sync::{mpsc, oneshot, Semaphore};
use tokio::task::JoinSet;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tracing::{info, warn};

/// Listed in `supported_commands` by a Node that serves network tunnels.
pub const CAPABILITY: &str = "network.tunnel";
/// The phone's port for the proxy (`XENON_NET_PROXY_DEVICE_PORT`).
pub const DEFAULT_DEVICE_PROXY_PORT: u16 = 18765;

pub const FRAME_OPEN: u8 = 1;
pub const FRAME_OPENED: u8 = 2;
pub const FRAME_DATA: u8 = 3;
pub const FRAME_ACK: u8 = 4;
pub const FRAME_CLOSE: u8 = 5;
/// Largest DATA payload in one frame.
pub const MAX_DATA: usize = 32 * 1024;
/// Unacknowledged DATA a sender may have in flight per stream.
pub const WINDOW: usize = 256 * 1024;
const MAX_STREAMS: usize = 256;
const OPEN_TIMEOUT: Duration = Duration::from_secs(30);
const HEAD_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_HEAD: usize = 16 * 1024;

pub fn encode(kind: u8, stream: u32, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(kind);
    out.extend_from_slice(&stream.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn decode(frame: &[u8]) -> Option<(u8, u32, &[u8])> {
    if frame.len() < 5 || !(FRAME_OPEN..=FRAME_CLOSE).contains(&frame[0]) {
        return None;
    }
    let stream = u32::from_be_bytes([frame[1], frame[2], frame[3], frame[4]]);
    let payload = &frame[5..];
    if frame[0] == FRAME_DATA && payload.len() > MAX_DATA {
        return None;
    }
    Some((frame[0], stream, payload))
}

/// One allowlist entry: host exact, `*.suffix` or `*`; port a number or any.
#[derive(Debug, Clone, PartialEq)]
pub struct HostRule {
    host: String,
    port: Option<u16>,
}

impl HostRule {
    pub fn parse(entry: &str) -> Option<HostRule> {
        let (host, port) = entry.rsplit_once(':')?;
        let host = host
            .strip_prefix('[')
            .and_then(|h| h.strip_suffix(']'))
            .unwrap_or(host)
            .to_ascii_lowercase();
        let port = match port {
            "*" => None,
            p => Some(p.parse::<u16>().ok().filter(|p| *p > 0)?),
        };
        if host.is_empty() || host.contains(char::is_whitespace) {
            return None;
        }
        Some(HostRule { host, port })
    }

    pub fn matches(&self, host: &str, port: u16) -> bool {
        if self.port.is_some_and(|p| p != port) {
            return false;
        }
        let host = host.to_ascii_lowercase();
        let host = host.trim_end_matches('.');
        match self.host.as_str() {
            "*" => true,
            rule if rule.starts_with("*.") => host.ends_with(&rule[1..]),
            rule => rule == host,
        }
    }
}

pub fn allowed(rules: &[HostRule], host: &str, port: u16) -> bool {
    rules.iter().any(|r| r.matches(host, port))
}

/// `host:port` as the relay names a target; IPv6 in brackets.
fn target_text(host: &str, port: u16) -> String {
    if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

/// What `automation.start` asks for in its `network` param.
#[derive(Debug, Clone, PartialEq)]
pub struct NetworkRequest {
    pub channel_id: String,
    pub hosts: Vec<HostRule>,
    pub ports: Vec<u16>,
    pub proxy: bool,
}

/// None when the session asks for no tunnel.
pub fn parse_request(params: &Map<String, Value>) -> Result<Option<NetworkRequest>> {
    let Some(network) = params.get("network") else {
        return Ok(None);
    };
    let channel_id = network
        .get("channel_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty() && id.len() <= 100)
        .ok_or_else(|| anyhow!("network.channel_id is required"))?
        .to_string();
    let hosts = network
        .get("hosts")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("network.hosts is required"))?
        .iter()
        .map(|h| {
            h.as_str()
                .and_then(HostRule::parse)
                .ok_or_else(|| anyhow!("network.hosts has a bad entry"))
        })
        .collect::<Result<Vec<_>>>()?;
    let ports = match network.get("ports") {
        None => Vec::new(),
        Some(list) => list
            .as_array()
            .ok_or_else(|| anyhow!("network.ports must be a list"))?
            .iter()
            .map(|p| {
                p.as_u64()
                    .and_then(|p| u16::try_from(p).ok())
                    .filter(|p| *p > 0)
                    .ok_or_else(|| anyhow!("network.ports has a bad port"))
            })
            .collect::<Result<Vec<_>>>()?,
    };
    let proxy = network
        .get("proxy")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !proxy && ports.is_empty() {
        bail!("network asks for neither a proxy nor ports");
    }
    Ok(Some(NetworkRequest {
        channel_id,
        hosts,
        ports,
        proxy,
    }))
}

// ── Proxy requests ───────────────────────────────────────────────────────────

#[derive(Debug, PartialEq)]
pub enum ProxyRequest {
    /// `CONNECT host:port`: bytes pass through untouched (TLS stays end to end).
    Connect { host: String, port: u16 },
    /// An absolute-form `http://` request, rewritten to origin form with `Connection: close`.
    Http {
        host: String,
        port: u16,
        head: Vec<u8>,
    },
}

/// Parse a proxy request head (up to and including the blank line).
pub fn parse_proxy_head(head: &[u8]) -> std::result::Result<ProxyRequest, &'static str> {
    let text = std::str::from_utf8(head).map_err(|_| "request head is not text")?;
    let mut lines = text.split("\r\n");
    let request_line = lines.next().ok_or("empty request")?;
    let mut parts = request_line.split(' ');
    let (Some(method), Some(target), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err("malformed request line");
    };
    if !version.starts_with("HTTP/1.") || method.is_empty() {
        return Err("malformed request line");
    }
    let split_host = |authority: &str, default: u16| -> Option<(String, u16)> {
        let (host, port) = if let Some(rest) = authority.strip_prefix('[') {
            let (h, after) = rest.split_once(']')?;
            let port = match after.strip_prefix(':') {
                Some(p) => p.parse().ok()?,
                None if after.is_empty() => default,
                None => return None,
            };
            (h.to_string(), port)
        } else {
            match authority.rsplit_once(':') {
                Some((h, p)) => (h.to_string(), p.parse().ok()?),
                None => (authority.to_string(), default),
            }
        };
        (!host.is_empty() && port > 0).then(|| (host.to_ascii_lowercase(), port))
    };
    if method.eq_ignore_ascii_case("CONNECT") {
        let (host, port) = split_host(target, 0).ok_or("bad CONNECT target")?;
        return Ok(ProxyRequest::Connect { host, port });
    }
    let rest = target
        .strip_prefix("http://")
        .ok_or("only absolute http:// requests and CONNECT are proxied")?;
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    if authority.contains('@') {
        return Err("credentials in the URL are not proxied");
    }
    let (host, port) = split_host(authority, 80).ok_or("bad host")?;
    let mut out = format!("{method} {path} {version}\r\n");
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let name = line.split(':').next().unwrap_or("").trim();
        let hop_by_hop = [
            "proxy-connection",
            "connection",
            "keep-alive",
            "proxy-authorization",
        ]
        .iter()
        .any(|h| name.eq_ignore_ascii_case(h));
        if !hop_by_hop {
            out.push_str(line);
            out.push_str("\r\n");
        }
    }
    out.push_str("Connection: close\r\n\r\n");
    Ok(ProxyRequest::Http {
        host,
        port,
        head: out.into_bytes(),
    })
}

// ── Relay ────────────────────────────────────────────────────────────────────

/// One stream's state, shared by the Hub reader and the phone connection's two pumps.
struct Slot {
    opened: Option<oneshot::Sender<std::result::Result<(), String>>>,
    /// DATA from the tester, to be written to the phone.
    to_phone: mpsc::UnboundedSender<Vec<u8>>,
    /// Bytes of DATA received and not yet written to the phone; more than WINDOW breaks the rule.
    queued: Arc<AtomicUsize>,
    /// Bytes this side may still send before an ACK; closed when the stream ends.
    credit: Arc<Semaphore>,
}

struct Relay {
    out: mpsc::UnboundedSender<WsMessage>,
    slots: Mutex<HashMap<u32, Slot>>,
    next: AtomicU32,
    alive: AtomicBool,
    hosts: Vec<HostRule>,
}

/// A stream the tester's client accepted.
struct Opened {
    id: u32,
    to_phone: mpsc::UnboundedReceiver<Vec<u8>>,
    queued: Arc<AtomicUsize>,
    credit: Arc<Semaphore>,
}

impl Relay {
    fn send(&self, kind: u8, stream: u32, payload: &[u8]) {
        let _ = self
            .out
            .send(WsMessage::Binary(encode(kind, stream, payload)));
    }

    /// Forget a stream; its pumps see the credit closed and the channel ended.
    fn drop_slot(&self, id: u32) -> Option<Slot> {
        let slot = self.slots.lock().unwrap().remove(&id)?;
        slot.credit.close();
        Some(slot)
    }

    /// End a stream from this side, telling the Hub.
    fn close(&self, id: u32, reason: &str) {
        if self.drop_slot(id).is_some() {
            self.send(FRAME_CLOSE, id, reason.as_bytes());
        }
    }

    async fn open(&self, host: &str, port: u16) -> std::result::Result<Opened, String> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err("tunnel channel closed".into());
        }
        let (tx, rx) = oneshot::channel();
        let (to_phone, to_phone_rx) = mpsc::unbounded_channel();
        let queued = Arc::new(AtomicUsize::new(0));
        let credit = Arc::new(Semaphore::new(WINDOW));
        let id = {
            let mut slots = self.slots.lock().unwrap();
            if slots.len() >= MAX_STREAMS {
                return Err("too many connections through the tunnel".into());
            }
            let mut id = self.next.fetch_add(1, Ordering::SeqCst);
            while id == 0 || slots.contains_key(&id) {
                id = self.next.fetch_add(1, Ordering::SeqCst);
            }
            slots.insert(
                id,
                Slot {
                    opened: Some(tx),
                    to_phone,
                    queued: queued.clone(),
                    credit: credit.clone(),
                },
            );
            id
        };
        self.send(FRAME_OPEN, id, target_text(host, port).as_bytes());
        match timeout(OPEN_TIMEOUT, rx).await {
            Ok(Ok(Ok(()))) => Ok(Opened {
                id,
                to_phone: to_phone_rx,
                queued,
                credit,
            }),
            Ok(Ok(Err(reason))) => Err(reason),
            Ok(Err(_)) => Err("tunnel channel closed".into()),
            Err(_) => {
                self.close(id, "open timed out");
                Err("the tester's client did not answer in time".into())
            }
        }
    }

    /// A frame from the Hub.
    fn on_frame(&self, kind: u8, id: u32, payload: &[u8]) {
        match kind {
            FRAME_OPENED => {
                if let Some(slot) = self.slots.lock().unwrap().get_mut(&id) {
                    if let Some(opened) = slot.opened.take() {
                        let _ = opened.send(Ok(()));
                    }
                }
            }
            FRAME_DATA => {
                let overrun = {
                    let slots = self.slots.lock().unwrap();
                    let Some(slot) = slots.get(&id) else { return };
                    let now =
                        slot.queued.fetch_add(payload.len(), Ordering::SeqCst) + payload.len();
                    if now > WINDOW {
                        true
                    } else {
                        let _ = slot.to_phone.send(payload.to_vec());
                        false
                    }
                };
                if overrun {
                    self.close(id, "window overrun");
                }
            }
            FRAME_ACK => {
                if payload.len() == 4 {
                    let n = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
                    if let Some(slot) = self.slots.lock().unwrap().get(&id) {
                        let room = WINDOW.saturating_sub(slot.credit.available_permits());
                        slot.credit.add_permits((n as usize).min(room));
                    }
                }
            }
            FRAME_CLOSE => {
                if let Some(mut slot) = self.drop_slot(id) {
                    if let Some(opened) = slot.opened.take() {
                        let reason = String::from_utf8_lossy(payload).into_owned();
                        let _ = opened.send(Err(if reason.is_empty() {
                            "refused".into()
                        } else {
                            reason
                        }));
                    }
                }
            }
            _ => {}
        }
    }

    fn shut(&self) {
        self.alive.store(false, Ordering::SeqCst);
        let ids: Vec<u32> = self.slots.lock().unwrap().keys().copied().collect();
        for id in ids {
            if let Some(mut slot) = self.drop_slot(id) {
                if let Some(opened) = slot.opened.take() {
                    let _ = opened.send(Err("tunnel channel closed".into()));
                }
            }
        }
    }
}

/// Phone → tester: read from the phone, send DATA within the stream's credit.
/// Which directions of a stream have finished: the phone stopped sending (`UP_DONE`), the tester's
/// side stopped sending and all of it reached the phone (`DOWN_DONE`). Whoever finishes the second
/// one closes the stream, so a half-closed connection still gets its answer.
const UP_DONE: u8 = 1;
const DOWN_DONE: u8 = 2;

async fn pump_up(
    relay: Arc<Relay>,
    id: u32,
    mut read: impl AsyncRead + Unpin,
    credit: Arc<Semaphore>,
    ends: Arc<AtomicU8>,
) {
    let mut buf = vec![0u8; MAX_DATA];
    loop {
        let n = match read.read(&mut buf).await {
            Ok(0) => break,
            Err(_) => return relay.close(id, "phone connection broke"),
            Ok(n) => n,
        };
        match credit.acquire_many(n as u32).await {
            Ok(permit) => permit.forget(),
            Err(_) => return, // the stream ended on the other side
        }
        relay.send(FRAME_DATA, id, &buf[..n]);
    }
    // An empty DATA says the phone will send no more; the answer may still be on its way.
    relay.send(FRAME_DATA, id, &[]);
    if ends.fetch_or(UP_DONE, Ordering::SeqCst) & DOWN_DONE != 0 {
        relay.close(id, "");
    }
}

/// Tester → phone: write DATA to the phone and acknowledge it.
async fn pump_down(
    relay: Arc<Relay>,
    id: u32,
    mut write: impl AsyncWrite + Unpin,
    mut data: mpsc::UnboundedReceiver<Vec<u8>>,
    queued: Arc<AtomicUsize>,
    ends: Arc<AtomicU8>,
) {
    while let Some(chunk) = data.recv().await {
        if chunk.is_empty() {
            // The tester's side sent everything: pass the end on to the phone.
            let _ = write.shutdown().await;
            if ends.fetch_or(DOWN_DONE, Ordering::SeqCst) & UP_DONE != 0 {
                relay.close(id, "");
            }
            return;
        }
        if write.write_all(&chunk).await.is_err() {
            relay.close(id, "phone connection broke");
            return;
        }
        queued.fetch_sub(chunk.len(), Ordering::SeqCst);
        relay.send(FRAME_ACK, id, &(chunk.len() as u32).to_be_bytes());
    }
    let _ = write.shutdown().await;
}

/// Send bytes the Node produced itself (a rewritten request head) as DATA, within credit.
async fn send_initial(relay: &Relay, opened: &Opened, bytes: &[u8]) -> bool {
    for chunk in bytes.chunks(MAX_DATA) {
        match opened.credit.acquire_many(chunk.len() as u32).await {
            Ok(permit) => permit.forget(),
            Err(_) => return false,
        }
        relay.send(FRAME_DATA, opened.id, chunk);
    }
    true
}

fn run_pumps<S>(relay: Arc<Relay>, phone: S, opened: Opened)
where
    S: AsyncRead + AsyncWrite + Send + 'static,
{
    let (read, write) = tokio::io::split(phone);
    let ends = Arc::new(AtomicU8::new(0));
    tokio::spawn(pump_up(
        relay.clone(),
        opened.id,
        read,
        opened.credit,
        ends.clone(),
    ));
    tokio::spawn(pump_down(
        relay,
        opened.id,
        write,
        opened.to_phone,
        opened.queued,
        ends,
    ));
}

/// Opens streams to the tunnel's hosts for the capture proxy (docs/adr/0034): each is a byte
/// stream on the relay, so the tester's client still does the dialling.
#[derive(Clone)]
pub struct TunnelDialer(Arc<Relay>);

impl TunnelDialer {
    pub fn allows(&self, host: &str, port: u16) -> bool {
        allowed(&self.0.hosts, host, port)
    }

    /// A stream to `host:port` through the tunnel, or why not.
    pub async fn dial(&self, host: &str, port: u16) -> std::result::Result<DuplexStream, String> {
        if !self.allows(host, port) {
            return Err(format!(
                "{} is not in this Xenon network tunnel",
                target_text(host, port)
            ));
        }
        let opened = self.0.open(host, port).await?;
        let (ours, theirs) = tokio::io::duplex(WINDOW);
        run_pumps(self.0.clone(), theirs, opened);
        Ok(ours)
    }
}

#[cfg(test)]
impl TunnelDialer {
    /// A dialer over a relay with no WebSocket behind it, for tests of what dials through it: the
    /// returned end sees every OPEN and answers it.
    pub(crate) fn fake(hosts: &[&str]) -> (TunnelDialer, FakeRelayEnd) {
        let (out, out_rx) = mpsc::unbounded_channel();
        let relay = Arc::new(Relay {
            out,
            slots: Mutex::new(HashMap::new()),
            next: AtomicU32::new(1),
            alive: AtomicBool::new(true),
            hosts: hosts.iter().map(|h| HostRule::parse(h).unwrap()).collect(),
        });
        (TunnelDialer(relay.clone()), FakeRelayEnd { relay, out_rx })
    }
}

/// The tester's side of a [`TunnelDialer::fake`].
#[cfg(test)]
pub(crate) struct FakeRelayEnd {
    relay: Arc<Relay>,
    out_rx: mpsc::UnboundedReceiver<WsMessage>,
}

#[cfg(test)]
impl FakeRelayEnd {
    /// The next OPEN the Node sent: its stream id and `host:port`.
    pub(crate) async fn next_open(&mut self) -> (u32, String) {
        loop {
            let Some(WsMessage::Binary(data)) = self.out_rx.recv().await else {
                panic!("the relay closed before an OPEN");
            };
            if let Some((FRAME_OPEN, id, payload)) = decode(&data) {
                return (id, String::from_utf8_lossy(payload).into_owned());
            }
        }
    }

    pub(crate) fn accept(&self, id: u32) {
        self.relay.on_frame(FRAME_OPENED, id, &[]);
    }

    pub(crate) fn refuse(&self, id: u32, reason: &str) {
        self.relay.on_frame(FRAME_CLOSE, id, reason.as_bytes());
    }

    /// The next bytes the phone sent on stream `id`.
    pub(crate) async fn next_data(&mut self, id: u32) -> Vec<u8> {
        loop {
            let Some(WsMessage::Binary(data)) = self.out_rx.recv().await else {
                panic!("the relay closed before DATA");
            };
            if let Some((FRAME_DATA, stream, payload)) = decode(&data) {
                if stream == id {
                    return payload.to_vec();
                }
            }
        }
    }

    /// Bytes from the tunnel's far end to the phone; empty says the far end sends no more.
    pub(crate) fn send(&self, id: u32, bytes: &[u8]) {
        self.relay.on_frame(FRAME_DATA, id, bytes);
    }

    /// The tunnel's channel went: every stream ends and every later OPEN is refused.
    pub(crate) fn close(&self) {
        self.relay.shut();
    }

    /// Whether the Node has sent nothing (no OPEN) since the last read.
    pub(crate) fn saw_nothing(&mut self) -> bool {
        self.out_rx.try_recv().is_err()
    }
}

/// What serves the phone's proxy port when a session captures its traffic: given the bound
/// listener, and the tunnel's dialer when the session has a tunnel.
pub type ProxyServer =
    Box<dyn FnOnce(TcpListener, Option<TunnelDialer>) -> tokio::task::JoinHandle<()> + Send>;

async fn serve_port(relay: Arc<Relay>, listener: TcpListener, port: u16) {
    while let Ok((phone, _)) = listener.accept().await {
        let relay = relay.clone();
        tokio::spawn(async move {
            match relay.open("localhost", port).await {
                Ok(opened) => run_pumps(relay, phone, opened),
                Err(reason) => info!(port, reason, "tunnel refused a forwarded connection"),
            }
        });
    }
}

async fn reply(phone: &mut TcpStream, status: &str, message: &str) {
    let body = format!("{message}\n");
    let text = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\nX-Xenon-Tunnel: refused\r\n\r\n{body}",
        body.len()
    );
    let _ = phone.write_all(text.as_bytes()).await;
    let _ = phone.shutdown().await;
}

async fn read_head(phone: &mut TcpStream) -> Option<(Vec<u8>, Vec<u8>)> {
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    loop {
        let n = phone.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let rest = buf.split_off(end + 4);
            return Some((buf, rest));
        }
        if buf.len() > MAX_HEAD {
            return None;
        }
    }
}

async fn serve_proxy_connection(relay: Arc<Relay>, mut phone: TcpStream) {
    let Ok(Some((head, rest))) = timeout(HEAD_TIMEOUT, read_head(&mut phone)).await else {
        return;
    };
    let request = match parse_proxy_head(&head) {
        Ok(r) => r,
        Err(why) => return reply(&mut phone, "400 Bad Request", why).await,
    };
    let (host, port) = match &request {
        ProxyRequest::Connect { host, port } | ProxyRequest::Http { host, port, .. } => {
            (host.clone(), *port)
        }
    };
    // Checked here first so the phone gets a clear answer; the Hub and the client check again.
    if !allowed(&relay.hosts, &host, port) {
        return reply(
            &mut phone,
            "403 Forbidden",
            &format!(
                "{} is not in this Xenon network tunnel",
                target_text(&host, port)
            ),
        )
        .await;
    }
    let opened = match relay.open(&host, port).await {
        Ok(opened) => opened,
        Err(reason) => return reply(&mut phone, "502 Bad Gateway", &reason).await,
    };
    match request {
        ProxyRequest::Connect { .. } => {
            if phone
                .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
                .await
                .is_err()
            {
                relay.close(opened.id, "phone went away");
                return;
            }
            if !rest.is_empty() && !send_initial(&relay, &opened, &rest).await {
                return;
            }
        }
        ProxyRequest::Http { head, .. } => {
            let mut first = head;
            first.extend_from_slice(&rest);
            if !send_initial(&relay, &opened, &first).await {
                return;
            }
        }
    }
    run_pumps(relay, phone, opened);
}

async fn serve_proxy(relay: Arc<Relay>, listener: TcpListener) {
    while let Ok((phone, _)) = listener.accept().await {
        tokio::spawn(serve_proxy_connection(relay.clone(), phone));
    }
}

/// Relay frames over the Hub channel until it ends.
async fn run_channel(
    relay: Arc<Relay>,
    socket: HubSocket,
    mut out: mpsc::UnboundedReceiver<WsMessage>,
) {
    let (mut sink, mut inbound) = socket.split();
    let outcome: Result<()> = async {
        loop {
            tokio::select! {
                Some(message) = out.recv() => sink.send(message).await?,
                message = inbound.next() => match message {
                    None | Some(Ok(WsMessage::Close(_))) => return Ok(()),
                    Some(Err(e)) => return Err(e.into()),
                    Some(Ok(WsMessage::Binary(data))) => {
                        if let Some((kind, id, payload)) = decode(&data) {
                            relay.on_frame(kind, id, payload);
                        }
                    }
                    Some(Ok(_)) => {}
                },
            }
        }
    }
    .await;
    if let Err(e) = outcome {
        warn!(error = %e, "network tunnel channel stopped");
    }
    relay.shut();
    let _ = sink.close().await;
}

// ── The phone ────────────────────────────────────────────────────────────────

/// What the Node changed on one phone, kept until it is put back.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
struct DeviceRecord {
    /// `http_proxy` before the Node set it (`null` when unset); None when the proxy was not set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    previous_proxy: Option<String>,
    /// Device ports with an `adb reverse` the Node made.
    #[serde(default)]
    reverses: Vec<u16>,
    /// The capture CA's tmpfs over an emulator's trust store (docs/adr/0034), recorded before
    /// it is mounted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ca_mount: Option<crate::emulator_ca::CaMount>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Records {
    #[serde(default)]
    devices: HashMap<String, DeviceRecord>,
}

/// The whole of a CA install. With the take-down after a failed one, 25 s at most before Appium
/// starts, so `automation.start` (whose Appium may take up to 90 s) stays within the Hub's 120 s.
/// The install is about a hundred and fifty small files copied in one root shell: seconds.
const CA_INSTALL_BUDGET: Duration = Duration::from_secs(15);
/// Withdrawing a failed install and taking down what it left, before the session goes on
/// without it.
const CA_TAKE_DOWN_BUDGET: Duration = Duration::from_secs(10);

/// What a capture start's CA install came to.
#[derive(Debug)]
pub struct CaInstall {
    /// For the Hub: whether the phone will trust the capture CA.
    pub answer: xenon_proto::CaptureStartAnswer,
    /// Whether the phone may trust it: also true when a failed install's mount could not be
    /// verified gone, so the capture keeps the phone's own services out all the same.
    pub system_trust: bool,
}

/// The value that turns Android's global proxy off; deleting the setting does not.
const NO_PROXY: &str = ":0";

pub struct Network {
    adb: String,
    path: PathBuf,
    device_port: u16,
    records: tokio::sync::Mutex<Records>,
    /// [`CA_INSTALL_BUDGET`] and [`CA_TAKE_DOWN_BUDGET`]; shorter in tests.
    ca_budgets: (Duration, Duration),
    /// `<state>.android-capture.json`: the real phones set up for the capture CA.
    user_ca_path: Option<PathBuf>,
}

/// A session's relay over its network channel to the Hub, with nothing on a phone: an Android
/// session's [`Network`] points the phone at it over adb, an iPhone's own proxy port dials
/// through it ([`TunnelRelay::dialer`]). Dropped, it ends the channel and every stream.
pub struct TunnelRelay {
    relay: Arc<Relay>,
    /// Relays frames until the channel ends; None for a capture with no tunnel.
    channel: Option<tokio::task::JoinHandle<()>>,
}

impl TunnelRelay {
    /// Relay the tunnel to `hosts` over `socket`.
    pub fn start(hosts: Vec<HostRule>, socket: HubSocket) -> TunnelRelay {
        let (out, out_rx) = mpsc::unbounded_channel();
        let relay = Arc::new(Relay {
            out,
            slots: Mutex::new(HashMap::new()),
            next: AtomicU32::new(1),
            alive: AtomicBool::new(true),
            hosts,
        });
        let channel = tokio::spawn(run_channel(relay.clone(), socket, out_rx));
        TunnelRelay {
            relay,
            channel: Some(channel),
        }
    }

    /// A relay that refuses every stream: a capture with no tunnel.
    fn closed() -> TunnelRelay {
        let (out, _unused) = mpsc::unbounded_channel();
        TunnelRelay {
            relay: Arc::new(Relay {
                out,
                slots: Mutex::new(HashMap::new()),
                next: AtomicU32::new(1),
                alive: AtomicBool::new(false),
                hosts: Vec::new(),
            }),
            channel: None,
        }
    }

    /// Opens streams to the tunnel's hosts on this relay.
    pub fn dialer(&self) -> TunnelDialer {
        TunnelDialer(self.relay.clone())
    }

    /// End the channel and every stream on it, and wait for the channel to close.
    pub async fn stop(mut self) {
        if let Some(channel) = self.channel.take() {
            channel.abort();
            let _ = channel.await;
        }
        self.relay.shut();
    }
}

impl Drop for TunnelRelay {
    fn drop(&mut self) {
        if let Some(channel) = self.channel.take() {
            channel.abort();
        }
        self.relay.shut();
    }
}

/// One session's tunnel: its listeners and relay, ended by [`NetSession::stop`].
pub struct NetSession {
    tasks: JoinSet<()>,
    relay: Option<TunnelRelay>,
    network: Arc<Network>,
    serial: String,
}

impl NetSession {
    /// Close the listeners and every stream, then put the phone back.
    pub async fn stop(mut self) {
        self.tasks.abort_all();
        while self.tasks.join_next().await.is_some() {}
        if let Some(relay) = self.relay.take() {
            relay.stop().await;
        }
        if let Err(e) = self.network.restore_device(&self.serial).await {
            warn!(device = self.serial, error = %e, "could not put the phone's network back; will retry");
        }
    }
}

impl Network {
    pub fn new(adb: String, path: PathBuf, device_port: u16) -> Self {
        let records = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Network {
            adb,
            path,
            device_port,
            records: tokio::sync::Mutex::new(records),
            ca_budgets: (CA_INSTALL_BUDGET, CA_TAKE_DOWN_BUDGET),
            user_ca_path: None,
        }
    }

    /// Read the real phones set up for the capture CA from `path` (`crate::android_capture`), so
    /// a capture on one says so instead of `real_device`.
    pub fn with_user_ca_records(mut self, path: PathBuf) -> Self {
        self.user_ca_path = Some(path);
        self
    }

    /// Why the CA is not in a real phone's system store: set up for this CA's user store, or not.
    fn real_device_reason(
        &self,
        serial: &str,
        ca: &crate::capture::CaptureCa,
    ) -> crate::emulator_ca::NotInstalled {
        use crate::emulator_ca::NotInstalled;
        let Some(path) = &self.user_ca_path else {
            return NotInstalled::RealDevice;
        };
        use crate::android_capture::SetUp;
        let sha = crate::android_capture::ca_sha256(ca.cert_der());
        match crate::android_capture::is_set_up(path, serial, &sha) {
            Ok(SetUp::Yes) => NotInstalled::UserCa,
            Ok(SetUp::No) => NotInstalled::RealDevice,
            Ok(SetUp::OtherCa) => {
                warn!(
                    device = serial,
                    "the phone was set up for another capture CA; run `xenon-node android-capture-setup --serial {serial}` again"
                );
                NotInstalled::RealDevice
            }
            Err(e) => {
                // A capture never fails on this: it only words the answer.
                warn!(device = serial, error = %e, "could not read which phones are set up for the capture CA");
                NotInstalled::RealDevice
            }
        }
    }

    /// `<state>.net.json` beside the Node's state file.
    pub fn records_path(state_path: &std::path::Path) -> PathBuf {
        state_path.with_extension("net.json")
    }

    fn save(&self, records: &Records) -> Result<()> {
        let tmp = self.path.with_extension("net.json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(records)?)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        }
        std::fs::rename(&tmp, &self.path)?;
        Ok(())
    }

    async fn adb(&self, serial: &str, args: &[&str]) -> Result<String> {
        let output = timeout(
            Duration::from_secs(20),
            Process::new(&self.adb)
                .arg("-s")
                .arg(serial)
                .args(args)
                .kill_on_drop(true)
                .output(),
        )
        .await
        .context("adb timed out")?
        .context("running adb")?;
        if !output.status.success() {
            bail!(
                "adb {} failed: {}",
                args.join(" "),
                String::from_utf8_lossy(&output.stderr).trim()
            );
        }
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    }

    fn own_proxy(&self) -> String {
        format!("127.0.0.1:{}", self.device_port)
    }

    /// Put back whatever was recorded for every phone; a phone that is not attached keeps its
    /// record for the next try.
    pub async fn restore_all(&self) {
        let serials: Vec<String> = self.records.lock().await.devices.keys().cloned().collect();
        for serial in serials {
            if let Err(e) = self.restore_device(&serial).await {
                warn!(device = serial, error = %e, "could not put the phone's network back yet");
            }
        }
    }

    /// Undo what the Node changed on this phone, and what it may have left with no record (a lost
    /// state file): a proxy that still names the Node's own device port, and a `xenon-ca` mount on
    /// an emulator's trust store. Safe to call any time. The Node-wide records lock is never held
    /// across an adb call.
    pub async fn restore_device(&self, serial: &str) -> Result<()> {
        let record = self.records.lock().await.devices.get(serial).cloned();
        let mut failed = None;
        if let Some(record) = &record {
            for port in &record.reverses {
                let spec = format!("tcp:{port}");
                // Already gone after an adb restart or a reboot: not an error.
                let _ = self.adb(serial, &["reverse", "--remove", &spec]).await;
            }
            let mut proxy_back = true;
            if let Some(previous) = &record.previous_proxy {
                let value = if previous.is_empty() || previous == "null" {
                    NO_PROXY
                } else {
                    previous.as_str()
                };
                if let Err(e) = self
                    .adb(
                        serial,
                        &["shell", "settings", "put", "global", "http_proxy", value],
                    )
                    .await
                {
                    proxy_back = false;
                    failed = Some(e);
                }
            }
            // Each undo is kept until it succeeds, and neither waits for the other.
            let mut ca_back = true;
            if let Some(mount) = &record.ca_mount {
                if let Err(e) = crate::emulator_ca::uninstall(&self.adb, serial, mount).await {
                    ca_back = false;
                    failed.get_or_insert(e);
                }
            }
            let mut records = self.records.lock().await;
            if let Some(left) = records.devices.get_mut(serial) {
                // Only what was read and put back is forgotten.
                if proxy_back && left.previous_proxy == record.previous_proxy {
                    left.previous_proxy = None;
                    left.reverses.retain(|p| !record.reverses.contains(p));
                }
                if ca_back && left.ca_mount == record.ca_mount {
                    left.ca_mount = None;
                }
                if left.previous_proxy.is_none()
                    && left.reverses.is_empty()
                    && left.ca_mount.is_none()
                {
                    records.devices.remove(serial);
                    info!(device = serial, "phone's network put back");
                }
            }
            self.save(&records)?;
        }
        if let Some(e) = failed {
            return Err(e);
        }
        // A CA mount nobody recorded (only on an emulator; a phone is never asked).
        if record.as_ref().is_none_or(|r| r.ca_mount.is_none()) {
            crate::emulator_ca::take_down(&self.adb, serial)
                .await
                .context("taking down an unrecorded CA mount")?;
        }
        let current = self
            .adb(
                serial,
                &["shell", "settings", "get", "global", "http_proxy"],
            )
            .await?;
        if current == self.own_proxy() {
            self.adb(
                serial,
                &["shell", "settings", "put", "global", "http_proxy", NO_PROXY],
            )
            .await?;
            let spec = format!("tcp:{}", self.device_port);
            let _ = self.adb(serial, &["reverse", "--remove", &spec]).await;
            warn!(
                device = serial,
                "removed a Xenon proxy setting nobody had recorded"
            );
        }
        Ok(())
    }

    async fn record(&self, serial: &str, change: impl FnOnce(&mut DeviceRecord)) -> Result<()> {
        let mut records = self.records.lock().await;
        change(records.devices.entry(serial.to_string()).or_default());
        self.save(&records)
    }

    /// Put the capture CA in an emulator's system trust store, for a capturing session, before
    /// Appium starts (docs/adr/0034). Never fails the session: the capture runs either way, and
    /// the answer says whether the phone will trust it. Taken down with the phone's proxy. Bounded
    /// by [`CA_INSTALL_BUDGET`] and [`CA_TAKE_DOWN_BUDGET`], so `automation.start` stays well
    /// within the Hub's wait. `hub_reads_user_ca`: the start's capture carried `user_ca`, so a
    /// real phone set up for the CA may be answered `user_ca` (an older Hub is told `real_device`).
    pub async fn install_ca(
        &self,
        serial: &str,
        ca: &crate::capture::CaptureCa,
        hub_reads_user_ca: bool,
    ) -> CaInstall {
        use crate::emulator_ca::{self, NotInstalled};
        use xenon_proto::{CaptureCaStatus, CaptureStartAnswer};
        let (install_budget, take_down_budget) = self.ca_budgets;
        let not_installed = |why: NotInstalled| CaInstall {
            answer: CaptureStartAnswer {
                ca: CaptureCaStatus::NotInstalled,
                reason: Some(why.reason()),
            },
            system_trust: false,
        };
        // Err(Err(why)): refused before anything changed; Err(Ok(e)): the install failed.
        type Attempt = std::result::Result<(), std::result::Result<anyhow::Error, NotInstalled>>;
        let attempt = async {
            let root = match emulator_ca::probe(&self.adb, serial).await {
                Ok(root) => root,
                Err(why) => return Attempt::Err(Err(why)),
            };
            emulator_ca::install(
                &self.adb,
                serial,
                root,
                &ca.cert_pem,
                ca.cert_der(),
                |mount| async move { self.record(serial, move |r| r.ca_mount = Some(mount)).await },
            )
            .await
            .map(|_| ())
            .map_err(Ok)
        };
        let failure = match timeout(install_budget, attempt).await {
            Ok(Ok(())) => {
                return CaInstall {
                    answer: CaptureStartAnswer {
                        ca: CaptureCaStatus::Installed,
                        reason: None,
                    },
                    system_trust: true,
                }
            }
            // Refused before anything was changed.
            Ok(Err(Err(NotInstalled::RealDevice))) if hub_reads_user_ca => {
                return not_installed(self.real_device_reason(serial, ca))
            }
            Ok(Err(Err(why))) => return not_installed(why),
            Ok(Err(Ok(e))) => e,
            Err(_) => anyhow!("the install took longer than {install_budget:?}"),
        };
        warn!(device = serial, error = %failure, "capture CA not installed; capturing without it");
        // Dropping the attempt killed only the local adb: its script may still be running on the
        // device. Withdraw its go-ahead first, so it undoes any mount it makes from now on, then
        // take down one it made already. Both done, nothing can be left mounted.
        let withdrawn = timeout(take_down_budget, async {
            emulator_ca::cancel(&self.adb, serial).await?;
            emulator_ca::take_down(&self.adb, serial).await
        })
        .await
        .unwrap_or_else(|_| Err(anyhow!("timed out after {take_down_budget:?}")));
        let mut answer = not_installed(NotInstalled::Failed);
        match withdrawn {
            Ok(()) => {
                if let Err(e) = self.forget_ca(serial).await {
                    warn!(device = serial, error = %e, "could not drop the CA mount's record");
                }
            }
            Err(e) => {
                // The record stays for the session's restore, and until then the phone may trust
                // the CA: its own services are kept out of the capture as if it did.
                warn!(device = serial, error = %e, "could not verify the CA mount is gone; will retry");
                answer.system_trust = true;
            }
        }
        answer
    }

    /// Drop the CA mount's record, once it is verified gone.
    async fn forget_ca(&self, serial: &str) -> Result<()> {
        let mut records = self.records.lock().await;
        let Some(left) = records.devices.get_mut(serial) else {
            return Ok(());
        };
        left.ca_mount = None;
        if left.previous_proxy.is_none() && left.reverses.is_empty() {
            records.devices.remove(serial);
        }
        self.save(&records)
    }

    /// Bind the session's listeners, point the phone at them and relay over `socket`.
    pub async fn start(
        self: &Arc<Self>,
        serial: &str,
        request: NetworkRequest,
        socket: HubSocket,
        capture: Option<ProxyServer>,
    ) -> Result<NetSession> {
        let tunnel = TunnelRelay::start(request.hosts.clone(), socket);
        let relay = tunnel.relay.clone();
        let mut session = NetSession {
            tasks: JoinSet::new(),
            relay: Some(tunnel),
            network: self.clone(),
            serial: serial.to_string(),
        };
        match self
            .point_phone(serial, &request, &relay, &mut session.tasks, capture)
            .await
        {
            Ok(()) => {
                info!(
                    device = serial,
                    proxy = request.proxy,
                    ports = ?request.ports,
                    "network tunnel ready"
                );
                Ok(session)
            }
            Err(e) => {
                session.stop().await;
                Err(e)
            }
        }
    }

    /// Point the phone's proxy at a capture proxy with no tunnel (docs/adr/0034); the session's
    /// stop puts the phone back as for a tunnel.
    pub async fn start_capture(
        self: &Arc<Self>,
        serial: &str,
        capture: ProxyServer,
    ) -> Result<NetSession> {
        let mut session = NetSession {
            tasks: JoinSet::new(),
            relay: Some(TunnelRelay::closed()),
            network: self.clone(),
            serial: serial.to_string(),
        };
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let local = listener.local_addr()?.port();
        let handle = capture(listener, None);
        session.tasks.spawn(async move {
            let _ = handle.await;
        });
        match self.point_proxy(serial, local).await {
            Ok(()) => {
                info!(device = serial, "network capture ready");
                Ok(session)
            }
            Err(e) => {
                session.stop().await;
                Err(e)
            }
        }
    }

    async fn point_phone(
        &self,
        serial: &str,
        request: &NetworkRequest,
        relay: &Arc<Relay>,
        tasks: &mut JoinSet<()>,
        capture: Option<ProxyServer>,
    ) -> Result<()> {
        for &port in &request.ports {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let local = listener.local_addr()?.port();
            tasks.spawn(serve_port(relay.clone(), listener, port));
            self.record(serial, |r| {
                if !r.reverses.contains(&port) {
                    r.reverses.push(port)
                }
            })
            .await?;
            self.adb(
                serial,
                &["reverse", &format!("tcp:{port}"), &format!("tcp:{local}")],
            )
            .await?;
        }
        if request.proxy || capture.is_some() {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let local = listener.local_addr()?.port();
            match capture {
                // The capture proxy reaches the tunnel's hosts through the relay.
                Some(serve) => {
                    let handle = serve(listener, Some(TunnelDialer(relay.clone())));
                    tasks.spawn(async move {
                        let _ = handle.await;
                    });
                }
                None => {
                    tasks.spawn(serve_proxy(relay.clone(), listener));
                }
            }
            self.point_proxy(serial, local).await?;
        }
        Ok(())
    }

    /// The phone's global proxy at `127.0.0.1:<device port>`, reversed to `local` on this host,
    /// recorded before each change.
    async fn point_proxy(&self, serial: &str, local: u16) -> Result<()> {
        {
            let device_port = self.device_port;
            self.record(serial, |r| {
                if !r.reverses.contains(&device_port) {
                    r.reverses.push(device_port)
                }
            })
            .await?;
            self.adb(
                serial,
                &[
                    "reverse",
                    &format!("tcp:{device_port}"),
                    &format!("tcp:{local}"),
                ],
            )
            .await?;
            let previous = self
                .adb(
                    serial,
                    &["shell", "settings", "get", "global", "http_proxy"],
                )
                .await?;
            // Recorded before it is changed, so a crash in between still puts it back.
            self.record(serial, |r| {
                r.previous_proxy.get_or_insert(previous);
            })
            .await?;
            self.adb(
                serial,
                &[
                    "shell",
                    "settings",
                    "put",
                    "global",
                    "http_proxy",
                    &self.own_proxy(),
                ],
            )
            .await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip() {
        let frame = encode(FRAME_DATA, 7, b"hello");
        assert_eq!(decode(&frame), Some((FRAME_DATA, 7, &b"hello"[..])));
        assert_eq!(decode(&[9, 0, 0, 0, 1]), None);
        assert_eq!(decode(&[1, 0, 0]), None);
        let too_big = encode(FRAME_DATA, 1, &vec![0; MAX_DATA + 1]);
        assert_eq!(decode(&too_big), None);
    }

    #[test]
    fn host_rules_match_exact_suffix_and_any() {
        let rules: Vec<HostRule> = ["staging.corp:443", "*.internal:*", "localhost:3000"]
            .iter()
            .map(|r| HostRule::parse(r).unwrap())
            .collect();
        assert!(allowed(&rules, "staging.corp", 443));
        assert!(allowed(&rules, "STAGING.corp.", 443));
        assert!(!allowed(&rules, "staging.corp", 80));
        assert!(allowed(&rules, "api.internal", 8080));
        assert!(!allowed(&rules, "internal", 8080));
        assert!(!allowed(&rules, "evilinternal", 8080));
        assert!(allowed(&rules, "localhost", 3000));
        assert!(!allowed(&rules, "localhost", 3001));
        assert!(allowed(
            &[HostRule::parse("*:*").unwrap()],
            "example.com",
            1
        ));
        assert!(allowed(&[HostRule::parse("[::1]:80").unwrap()], "::1", 80));
        assert_eq!(HostRule::parse("nohost"), None);
        assert_eq!(HostRule::parse("a:0"), None);
    }

    #[test]
    fn parses_the_network_param() {
        let params = serde_json::json!({
            "tunnel_id": "t",
            "network": { "channel_id": "c1", "hosts": ["a.b:443"], "ports": [3000], "proxy": false }
        });
        let request = parse_request(params.as_object().unwrap()).unwrap().unwrap();
        assert_eq!(request.channel_id, "c1");
        assert_eq!(request.ports, vec![3000]);
        assert!(!request.proxy);
        assert!(parse_request(serde_json::json!({}).as_object().unwrap())
            .unwrap()
            .is_none());
        let nothing =
            serde_json::json!({"network": {"channel_id": "c", "hosts": [], "proxy": false}});
        assert!(parse_request(nothing.as_object().unwrap()).is_err());
    }

    #[test]
    fn parses_proxy_requests() {
        assert_eq!(
            parse_proxy_head(b"CONNECT api.corp:443 HTTP/1.1\r\nHost: api.corp:443\r\n\r\n"),
            Ok(ProxyRequest::Connect {
                host: "api.corp".into(),
                port: 443
            })
        );
        let ProxyRequest::Http { host, port, head } = parse_proxy_head(
            b"GET http://Staging.Corp:8080/a?b=1 HTTP/1.1\r\nHost: staging.corp:8080\r\nProxy-Connection: keep-alive\r\nAccept: */*\r\n\r\n",
        )
        .unwrap() else {
            panic!("not http")
        };
        assert_eq!((host.as_str(), port), ("staging.corp", 8080));
        assert_eq!(
            String::from_utf8(head).unwrap(),
            "GET /a?b=1 HTTP/1.1\r\nHost: staging.corp:8080\r\nAccept: */*\r\nConnection: close\r\n\r\n"
        );
        let ProxyRequest::Http { port, .. } =
            parse_proxy_head(b"GET http://x.y HTTP/1.1\r\n\r\n").unwrap()
        else {
            panic!("not http")
        };
        assert_eq!(port, 80);
        assert!(parse_proxy_head(b"GET /relative HTTP/1.1\r\n\r\n").is_err());
        assert!(parse_proxy_head(b"GET https://x.y/ HTTP/1.1\r\n\r\n").is_err());
        assert!(parse_proxy_head(b"GET http://u:p@x.y/ HTTP/1.1\r\n\r\n").is_err());
    }

    #[test]
    fn records_survive_a_restart_of_the_node() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.net.json");
        let network = Network::new("adb".into(), path.clone(), DEFAULT_DEVICE_PROXY_PORT);
        let mut records = Records::default();
        records.devices.insert(
            "serial".into(),
            DeviceRecord {
                previous_proxy: Some(":0".into()),
                reverses: vec![18765, 3000],
                ca_mount: None,
            },
        );
        network.save(&records).unwrap();
        let again = Network::new("adb".into(), path, DEFAULT_DEVICE_PROXY_PORT);
        let loaded = again.records.try_lock().unwrap();
        assert_eq!(loaded.devices["serial"].reverses, vec![18765, 3000]);
        assert_eq!(
            loaded.devices["serial"].previous_proxy.as_deref(),
            Some(":0")
        );
    }

    fn capture_ca(dir: &std::path::Path) -> Arc<crate::capture::CaptureCa> {
        crate::capture::CaptureCa::load_or_create(&dir.join("node.json")).unwrap()
    }

    #[tokio::test]
    async fn puts_the_ca_on_a_rooted_emulator_records_it_and_takes_it_down() {
        use crate::emulator_ca::tests::{FakeAdb, Install};
        use xenon_proto::CaptureCaStatus;
        let fake = FakeAdb::new(33, true, false, Install::Ok);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.net.json");
        let network = Arc::new(Network::new(
            fake.adb(),
            path.clone(),
            DEFAULT_DEVICE_PROXY_PORT,
        ));
        let ca = capture_ca(dir.path());
        let install = network.install_ca("emulator-5554", &ca, true).await;
        assert_eq!(install.answer.ca, CaptureCaStatus::Installed, "{install:?}");
        assert!(install.system_trust);
        assert!(fake.is_mounted());
        let saved = std::fs::read_to_string(&path).unwrap();
        let file = format!(
            "{}.0",
            crate::emulator_ca::subject_hash_old(ca.cert_der()).unwrap()
        );
        assert!(saved.contains(&file), "{saved}");

        // A Node that restarts finds the record and takes the mount down.
        let again = Network::new(fake.adb(), path.clone(), DEFAULT_DEVICE_PROXY_PORT);
        again.restore_all().await;
        assert!(!fake.is_mounted());
        assert!(!std::fs::read_to_string(&path).unwrap().contains("ca_mount"));
        assert!(!fake.touched_adbd(), "{}", fake.calls());
    }

    #[tokio::test]
    async fn answers_why_the_ca_was_not_installed_and_leaves_nothing() {
        use crate::emulator_ca::tests::{FakeAdb, Install};
        let dir = tempfile::tempdir().unwrap();
        let ca = capture_ca(dir.path());
        let this_ca = crate::android_capture::ca_sha256(ca.cert_der());
        // (adb, device, the CA it was set up for, the start carried capture.user_ca, the answer)
        for (fake, serial, set_up_for, hub_reads_user_ca, reason) in [
            (
                FakeAdb::new(33, true, false, Install::Ok),
                "381103b720057ece",
                None,
                true,
                "real_device",
            ),
            (
                FakeAdb::new(33, true, false, Install::Ok),
                "381103b720057ece",
                Some(this_ca.as_str()),
                true,
                "user_ca",
            ),
            // An older Hub would drop the whole start answer on a reason it does not know.
            (
                FakeAdb::new(33, true, false, Install::Ok),
                "381103b720057ece",
                Some(this_ca.as_str()),
                false,
                "real_device",
            ),
            (
                FakeAdb::new(34, true, false, Install::Ok),
                "emulator-5554",
                None,
                true,
                "android_14_or_later",
            ),
            (
                FakeAdb::new(33, false, false, Install::Ok),
                "emulator-5554",
                None,
                true,
                "no_root",
            ),
        ] {
            let path = fake.dir.path().join("node.net.json");
            let set_up = fake.dir.path().join("node.android-capture.json");
            if let Some(sha) = set_up_for {
                crate::android_capture::record(&set_up, serial, sha, std::time::SystemTime::now())
                    .unwrap();
            }
            let network = Network::new(fake.adb(), path.clone(), DEFAULT_DEVICE_PROXY_PORT)
                .with_user_ca_records(set_up);
            let answer = network
                .install_ca(serial, &ca, hub_reads_user_ca)
                .await
                .answer;
            assert_eq!(
                answer.reason.map(|r| serde_json::to_value(r).unwrap()),
                Some(serde_json::json!(reason))
            );
            assert!(!fake.is_mounted(), "{reason}");
            let saved = std::fs::read_to_string(&path).unwrap_or_default();
            assert!(!saved.contains("ca_mount"), "{reason}: {saved}");
            if serial.starts_with("emulator-") {
                continue;
            }
            assert_eq!(fake.calls(), "", "a real phone is never asked anything");
        }
    }

    #[tokio::test]
    async fn a_phone_set_up_for_another_ca_is_a_real_device() {
        use crate::emulator_ca::tests::{FakeAdb, Install};
        let dir = tempfile::tempdir().unwrap();
        let ca = capture_ca(dir.path());
        let fake = FakeAdb::new(33, true, false, Install::Ok);
        let set_up = fake.dir.path().join("node.android-capture.json");
        crate::android_capture::record(
            &set_up,
            "381103b720057ece",
            "00",
            std::time::SystemTime::now(),
        )
        .unwrap();
        let network = Network::new(
            fake.adb(),
            fake.dir.path().join("node.net.json"),
            DEFAULT_DEVICE_PROXY_PORT,
        )
        .with_user_ca_records(set_up);
        let answer = network
            .install_ca("381103b720057ece", &ca, true)
            .await
            .answer;
        assert_eq!(
            answer.reason,
            Some(xenon_proto::CaptureCaReason::RealDevice)
        );
        assert_eq!(fake.calls(), "", "a real phone is never asked anything");
    }

    #[tokio::test]
    async fn an_unreadable_record_is_a_real_device() {
        use crate::emulator_ca::tests::{FakeAdb, Install};
        let dir = tempfile::tempdir().unwrap();
        let ca = capture_ca(dir.path());
        let fake = FakeAdb::new(33, true, false, Install::Ok);
        let set_up = fake.dir.path().join("node.android-capture.json");
        std::fs::write(&set_up, "{").unwrap();
        let network = Network::new(
            fake.adb(),
            fake.dir.path().join("node.net.json"),
            DEFAULT_DEVICE_PROXY_PORT,
        )
        .with_user_ca_records(set_up);
        let answer = network
            .install_ca("381103b720057ece", &ca, true)
            .await
            .answer;
        assert_eq!(
            answer.reason,
            Some(xenon_proto::CaptureCaReason::RealDevice)
        );
        assert_eq!(fake.calls(), "", "a real phone is never asked anything");
    }

    #[tokio::test]
    async fn a_failed_install_leaves_nothing_mounted_and_the_session_drops_its_record() {
        use crate::emulator_ca::tests::{FakeAdb, Install};
        let dir = tempfile::tempdir().unwrap();
        let ca = capture_ca(dir.path());
        for install in [Install::Fails, Install::LeavesAMount] {
            let fake = FakeAdb::new(33, true, false, install);
            let path = fake.dir.path().join("node.net.json");
            let network = Network::new(fake.adb(), path.clone(), DEFAULT_DEVICE_PROXY_PORT);
            let install = network.install_ca("emulator-5554", &ca, true).await;
            assert_eq!(
                install.answer.reason,
                Some(xenon_proto::CaptureCaReason::InstallFailed)
            );
            assert!(!install.system_trust);
            // Taken down at once, whatever the script left, and so the record goes too.
            assert!(!fake.is_mounted());
            assert!(!std::fs::read_to_string(&path).unwrap().contains("ca_mount"));
            network.restore_device("emulator-5554").await.unwrap();
            assert!(!fake.is_mounted());
        }
    }

    /// An install that outruns its budget: the local adb is killed, but the script on the device
    /// goes on. Whether it mounted before the Node gave up or mounts after, nothing is left.
    #[tokio::test]
    async fn a_timed_out_install_leaves_nothing_mounted_even_when_it_mounts_later() {
        use crate::emulator_ca::tests::{FakeAdb, Install};
        let dir = tempfile::tempdir().unwrap();
        let ca = capture_ca(dir.path());
        for install in [Install::Hangs, Install::MountsLate] {
            let fake = FakeAdb::new(33, true, false, install);
            let path = fake.dir.path().join("node.net.json");
            let mut network = Network::new(fake.adb(), path.clone(), DEFAULT_DEVICE_PROXY_PORT);
            network.ca_budgets = (Duration::from_millis(500), Duration::from_secs(10));
            let started = std::time::Instant::now();
            let answer = network.install_ca("emulator-5554", &ca, true).await;
            // The start was not held for the script.
            assert!(started.elapsed() < Duration::from_secs(4), "{answer:?}");
            assert_eq!(
                answer.answer.reason,
                Some(xenon_proto::CaptureCaReason::InstallFailed)
            );
            assert!(!answer.system_trust);
            assert!(!fake.is_mounted());
            assert!(!std::fs::read_to_string(&path).unwrap().contains("ca_mount"));
            // Past the moment a late script mounts: it saw the go-ahead withdrawn and undid it.
            tokio::time::sleep(Duration::from_millis(1500)).await;
            assert!(!fake.is_mounted(), "{:?}", fake.mounts());
        }
    }

    /// Without the cancel the fake's late mount would stay: the test above is not vacuous.
    #[tokio::test]
    async fn a_late_mount_stays_while_its_go_ahead_does() {
        use crate::emulator_ca::tests::{FakeAdb, Install};
        let fake = FakeAdb::new(33, true, false, Install::MountsLate);
        std::fs::write(fake.dir.path().join("cert"), b"").unwrap();
        let script = fake.adb();
        let child = tokio::process::Command::new(&script)
            .args([
                "-s",
                "emulator-5554",
                "shell",
                "su 0 sh -c 'mount -t tmpfs'",
            ])
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let _ = timeout(Duration::from_millis(300), child.wait_with_output()).await;
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert!(fake.is_mounted());
    }

    /// A mount that cannot be verified gone: the answer stays `not_installed`, but the capture
    /// keeps the phone's own services out as if the CA were trusted, and the record stays.
    #[tokio::test]
    async fn an_unverified_take_down_keeps_system_hosts_out() {
        use crate::emulator_ca::tests::{FakeAdb, Install};
        let dir = tempfile::tempdir().unwrap();
        let ca = capture_ca(dir.path());
        let fake = FakeAdb::new(33, true, false, Install::LeavesAMount);
        fake.stuck();
        let path = fake.dir.path().join("node.net.json");
        let network = Network::new(fake.adb(), path.clone(), DEFAULT_DEVICE_PROXY_PORT);
        let install = network.install_ca("emulator-5554", &ca, true).await;
        assert_eq!(
            install.answer.ca,
            xenon_proto::CaptureCaStatus::NotInstalled
        );
        assert!(install.system_trust);
        assert!(fake.is_mounted());
        assert!(std::fs::read_to_string(&path).unwrap().contains("ca_mount"));
    }

    #[tokio::test]
    async fn a_start_takes_down_a_ca_mount_nobody_recorded() {
        use crate::emulator_ca::tests::{FakeAdb, Install};
        // A lost state file: our tmpfs is there, no record says so.
        let fake = FakeAdb::new(33, true, false, Install::Ok);
        fake.mount();
        let path = fake.dir.path().join("node.net.json");
        let network = Network::new(fake.adb(), path, DEFAULT_DEVICE_PROXY_PORT);
        network.restore_device("emulator-5554").await.unwrap();
        assert!(!fake.is_mounted());
        // Someone else's mount is left alone, and a phone is not even asked.
        let other = FakeAdb::new(33, true, false, Install::Ok);
        other.stack(&["tmpfs"]);
        let network = Network::new(
            other.adb(),
            other.dir.path().join("node.net.json"),
            DEFAULT_DEVICE_PROXY_PORT,
        );
        network.restore_device("emulator-5554").await.unwrap();
        assert_eq!(other.mounts(), vec!["tmpfs"]);
        network.restore_device("381103b720057ece").await.unwrap();
        assert!(!other.calls().contains("381103b720057ece shell cat"));
    }

    #[tokio::test]
    async fn a_ca_that_cannot_come_down_yet_keeps_its_record_but_not_the_proxys() {
        use crate::emulator_ca::tests::{FakeAdb, Install};
        // Mounted, but root is gone (no su): the proxy goes back, the mount waits.
        let fake = FakeAdb::new(33, false, false, Install::Ok);
        fake.mount();
        let path = fake.dir.path().join("node.net.json");
        let network = Network::new(fake.adb(), path.clone(), DEFAULT_DEVICE_PROXY_PORT);
        let mut records = Records::default();
        records.devices.insert(
            "emulator-5554".into(),
            DeviceRecord {
                previous_proxy: Some(":0".into()),
                reverses: vec![18765],
                ca_mount: Some(crate::emulator_ca::CaMount {
                    path: crate::emulator_ca::SYSTEM_STORE.into(),
                    file: "409489f0.0".into(),
                }),
            },
        );
        network.save(&records).unwrap();
        let network = Network::new(fake.adb(), path, DEFAULT_DEVICE_PROXY_PORT);
        let err = network.restore_device("emulator-5554").await.unwrap_err();
        assert!(format!("{err:#}").contains("no_root"), "{err:#}");
        assert!(fake.calls().contains("settings put global http_proxy :0"));
        let left = network.records.lock().await.devices["emulator-5554"].clone();
        assert_eq!(left.previous_proxy, None);
        assert!(left.reverses.is_empty());
        assert!(left.ca_mount.is_some());
    }

    /// The relay end to end over a real WebSocket: a fake Hub plays the tester's client.
    #[tokio::test]
    async fn relays_a_proxied_request_and_refuses_hosts_outside_the_tunnel() {
        use tokio_tungstenite::accept_async;
        let hub = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hub_port = hub.local_addr().unwrap().port();
        // The fake Hub + client: answer every OPEN with OPENED, then reply to the request.
        tokio::spawn(async move {
            let (tcp, _) = hub.accept().await.unwrap();
            let mut ws = accept_async(tcp).await.unwrap();
            while let Some(Ok(WsMessage::Binary(data))) = ws.next().await {
                let (kind, id, payload) = decode(&data).unwrap();
                match kind {
                    FRAME_OPEN => {
                        assert_eq!(payload, b"staging.corp:80");
                        ws.send(WsMessage::Binary(encode(FRAME_OPENED, id, &[])))
                            .await
                            .unwrap();
                    }
                    // An empty DATA is the phone's end (`pump_up`), sent once the test has read
                    // the answer and dropped its connection; it carries no request.
                    FRAME_DATA if payload.is_empty() => {}
                    FRAME_DATA => {
                        let text = String::from_utf8_lossy(payload).into_owned();
                        assert!(text.starts_with("GET /hello HTTP/1.1\r\n"), "{text}");
                        let body = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi";
                        ws.send(WsMessage::Binary(encode(FRAME_DATA, id, body)))
                            .await
                            .unwrap();
                        ws.send(WsMessage::Binary(encode(FRAME_CLOSE, id, &[])))
                            .await
                            .unwrap();
                    }
                    _ => {}
                }
            }
        });
        let (socket, _) = crate::tls::HubTls::plain()
            .connect(format!("ws://127.0.0.1:{hub_port}/"))
            .await
            .unwrap();
        let (out, out_rx) = mpsc::unbounded_channel();
        let relay = Arc::new(Relay {
            out,
            slots: Mutex::new(HashMap::new()),
            next: AtomicU32::new(1),
            alive: AtomicBool::new(true),
            hosts: vec![HostRule::parse("staging.corp:80").unwrap()],
        });
        tokio::spawn(run_channel(relay.clone(), socket, out_rx));
        let proxy = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_port = proxy.local_addr().unwrap().port();
        tokio::spawn(serve_proxy(relay, proxy));

        let fetch = |request: &'static str| async move {
            let mut phone = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
            phone.write_all(request.as_bytes()).await.unwrap();
            let mut answer = String::new();
            timeout(Duration::from_secs(5), phone.read_to_string(&mut answer))
                .await
                .unwrap()
                .unwrap();
            answer
        };
        let ok =
            fetch("GET http://staging.corp/hello HTTP/1.1\r\nHost: staging.corp\r\n\r\n").await;
        assert!(
            ok.starts_with("HTTP/1.1 200 OK") && ok.ends_with("hi"),
            "{ok}"
        );
        let refused = fetch("CONNECT intranet.node:22 HTTP/1.1\r\n\r\n").await;
        assert!(refused.starts_with("HTTP/1.1 403"), "{refused}");
    }

    /// Far more than one window each way through a port forward: the credit and ACK paths have to
    /// keep both directions moving, and nothing may break the window.
    #[tokio::test]
    async fn moves_a_mebibyte_each_way_within_the_windows() {
        use tokio_tungstenite::accept_async;
        const SIZE: usize = 1024 * 1024;
        let hub = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hub_port = hub.local_addr().unwrap().port();
        // The fake Hub + client: echoes every byte back, never more than a window unacknowledged.
        let far_end = tokio::spawn(async move {
            let (tcp, _) = hub.accept().await.unwrap();
            let ws = accept_async(tcp).await.unwrap();
            let (mut sink, mut source) = ws.split();
            let mut stream = 0;
            let mut received = 0usize;
            let mut sent = 0usize;
            let mut in_flight = 0usize;
            let mut owed: Vec<u8> = Vec::new();
            while let Some(Ok(WsMessage::Binary(data))) = source.next().await {
                let (kind, id, payload) = decode(&data).unwrap();
                match kind {
                    FRAME_OPEN => {
                        stream = id;
                        sink.send(WsMessage::Binary(encode(FRAME_OPENED, id, &[])))
                            .await
                            .unwrap();
                    }
                    FRAME_DATA => {
                        received += payload.len();
                        owed.extend_from_slice(payload);
                        let ack = (payload.len() as u32).to_be_bytes();
                        sink.send(WsMessage::Binary(encode(FRAME_ACK, id, &ack)))
                            .await
                            .unwrap();
                    }
                    FRAME_ACK => {
                        let n = u32::from_be_bytes(payload.try_into().unwrap()) as usize;
                        in_flight -= n;
                    }
                    FRAME_CLOSE => panic!("stream closed: {}", String::from_utf8_lossy(payload)),
                    _ => {}
                }
                while !owed.is_empty() && in_flight < WINDOW {
                    let n = owed.len().min(MAX_DATA).min(WINDOW - in_flight);
                    let chunk: Vec<u8> = owed.drain(..n).collect();
                    in_flight += n;
                    sent += n;
                    sink.send(WsMessage::Binary(encode(FRAME_DATA, stream, &chunk)))
                        .await
                        .unwrap();
                }
                if sent == SIZE && in_flight == 0 {
                    return received;
                }
            }
            received
        });
        let (socket, _) = crate::tls::HubTls::plain()
            .connect(format!("ws://127.0.0.1:{hub_port}/"))
            .await
            .unwrap();
        let (out, out_rx) = mpsc::unbounded_channel();
        let relay = Arc::new(Relay {
            out,
            slots: Mutex::new(HashMap::new()),
            next: AtomicU32::new(1),
            alive: AtomicBool::new(true),
            hosts: vec![HostRule::parse("localhost:3000").unwrap()],
        });
        tokio::spawn(run_channel(relay.clone(), socket, out_rx));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(serve_port(relay, listener, 3000));

        let phone = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let (mut read, mut write) = phone.into_split();
        let payload: Vec<u8> = (0..SIZE).map(|i| (i % 251) as u8).collect();
        let expected = payload.clone();
        let writer = tokio::spawn(async move { write.write_all(&payload).await.unwrap() });
        let mut back = vec![0u8; SIZE];
        timeout(Duration::from_secs(20), read.read_exact(&mut back))
            .await
            .expect("echo did not come back in time")
            .unwrap();
        writer.await.unwrap();
        assert!(back == expected, "the echo differs");
        let received = timeout(Duration::from_secs(5), far_end)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(received, SIZE);
    }
}
