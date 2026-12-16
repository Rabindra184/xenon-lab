//! iPhone network capture: the per-phone proxy listeners.
//!
//! Every set-up iPhone's Wi-Fi proxy points, for good, at its own port here (`ios_proxy`). While
//! no session captures the phone its traffic is passed through untouched: nothing decrypted,
//! recorded or logged, not even where it goes, since the phone is someone's between sessions.
//! While a session captures it, every connection is that session's [`Capture`]'s: attaching ends
//! the phone's idle connections, so apps already running reconnect through the capture, and
//! detaching closes the capture, ending everything it still serves. A session's private-network
//! tunnel holds the phone the same way: its hosts go through the tunnel and are never dialled
//! from the Node, and every other host is served as idle until the session lets the phone go.

use crate::capture::{send_upstream, spawn_until, Capture, OwnGuard, Upstream};
use crate::ios_proxy::{IosProxyConfig, Registry};
use crate::net_tunnel::TunnelDialer;
use anyhow::{bail, Context, Result};
use bytes::Bytes;
use http::{header, HeaderValue, Method, Request, Response, StatusCode};
use http_body_util::{combinators::BoxBody, BodyExt, Empty, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::convert::Infallible;
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

type Body = BoxBody<Bytes, hyper::Error>;

/// What an idle phone (no session capturing it) may hold open. Its connections live as long as
/// its apps keep them, and each holds a descriptor of the Node's: a phone opening and leaving
/// connections must not run the Node out of them.
#[derive(Debug, Clone, Copy)]
pub struct IdleLimits {
    /// A connection or tunnel with no byte either way for this long is closed.
    pub timeout: Duration,
    /// Open idle connections (each with the tunnel it became) per phone; more are refused.
    pub max_connections: usize,
}

impl Default for IdleLimits {
    fn default() -> Self {
        IdleLimits {
            timeout: Duration::from_secs(10 * 60),
            max_connections: 256,
        }
    }
}

/// One listener per phone, bound for as long as this lives.
pub struct PhoneProxies {
    config: Arc<IosProxyConfig>,
    registry: Arc<Mutex<Registry>>,
    /// The one guard for both idle and captured connections: the Node's own addresses refused.
    upstream: Upstream,
    limits: IdleLimits,
    phones: Mutex<HashMap<String, Phone>>,
}

struct Phone {
    port: u16,
    state: Arc<PhoneState>,
    task: JoinHandle<()>,
}

struct PhoneState {
    udid: String,
    /// Read and changed under one lock, so a connection is either idle under the token that a
    /// hold cancels, the capture's, or (a tunnel without a capture) the tunnel's or served as
    /// idle under `held`, which the hold's end cancels.
    route: Mutex<Route>,
    seen: AtomicU64,
    /// Idle connections open now, against `IdleLimits::max_connections`.
    idle_open: AtomicUsize,
}

/// The phone is held by a session while `capture` or `tunnel` is set.
struct Route {
    capture: Option<Arc<Capture>>,
    tunnel: Option<TunnelDialer>,
    /// Ends the phone's idle connections when a session holds the phone; replaced each time.
    idle: CancellationToken,
    /// Ends the connections a tunnel-only session serves as idle when it lets the phone go: they
    /// may be the tunnel's, and a capture's end does not reach them. Replaced each time.
    held: CancellationToken,
    /// Which hold set `capture` and `tunnel`, so a late guard never clears a later session's.
    hold: u64,
}

/// A session's hold on a phone. Dropping it closes the capture (everything it still serves
/// ends), ends what the session's tunnel carries, and the phone's connections go back to idle.
pub struct AttachGuard {
    state: Arc<PhoneState>,
    capture: Option<Arc<Capture>>,
    hold: u64,
}

impl Drop for AttachGuard {
    fn drop(&mut self) {
        let mut route = self.state.route.lock().unwrap();
        if route.hold == self.hold {
            route.capture = None;
            route.tunnel = None;
            std::mem::replace(&mut route.held, CancellationToken::new()).cancel();
        }
        drop(route);
        if let Some(capture) = &self.capture {
            capture.close();
        }
    }
}

/// Hold ids, never reused in this process.
static NEXT_HOLD: AtomicU64 = AtomicU64::new(1);

impl PhoneProxies {
    /// Bind every phone on record. A port that cannot be bound is logged and skipped, so one
    /// phone's port taken by something else costs only that phone.
    pub fn start(config: Arc<IosProxyConfig>, registry: Arc<Mutex<Registry>>) -> Arc<Self> {
        Self::start_limited(config, registry, OwnGuard::Live, IdleLimits::default())
    }

    /// `own` in place of this machine's addresses (`Off`: loopback upstreams reachable).
    #[cfg(test)]
    fn start_guarded_by(
        config: Arc<IosProxyConfig>,
        registry: Arc<Mutex<Registry>>,
        own: OwnGuard,
    ) -> Arc<Self> {
        Self::start_limited(config, registry, own, IdleLimits::default())
    }

    pub(crate) fn start_limited(
        config: Arc<IosProxyConfig>,
        registry: Arc<Mutex<Registry>>,
        own: OwnGuard,
        limits: IdleLimits,
    ) -> Arc<Self> {
        let udids = registry.lock().unwrap().udids();
        let proxies = Arc::new(PhoneProxies {
            upstream: Upstream::direct(config.allow_private, own),
            limits,
            config,
            registry,
            phones: Mutex::new(HashMap::new()),
        });
        for udid in udids {
            if let Err(e) = proxies.ensure(&udid) {
                tracing::warn!(
                    udid,
                    "iOS capture: the phone's proxy port is not served: {e:#}"
                );
            }
        }
        proxies
    }

    /// The phone's port, bound: allocated (and saved) for a phone new to the registry.
    pub fn ensure(&self, udid: &str) -> Result<u16> {
        let port = {
            let mut registry = self.registry.lock().unwrap();
            let had = registry.phone(udid).map(|p| p.port);
            let port = registry.port_for(udid)?;
            if had != Some(port) {
                // Unsaved, the port could move at the next start; the phone fetches its PAC file
                // again then, so this is worth a warning, not a refusal.
                if let Err(e) = registry.save() {
                    tracing::warn!("iOS capture: cannot save the phone record: {e:#}");
                }
            }
            port
        };
        let mut phones = self.phones.lock().unwrap();
        if phones.get(udid).is_some_and(|p| p.port == port) {
            return Ok(port);
        }
        let std_listener = std::net::TcpListener::bind((self.config.bind, port))
            .with_context(|| format!("binding {}:{port}", self.config.bind))?;
        std_listener.set_nonblocking(true)?;
        let listener = TcpListener::from_std(std_listener)?;
        // A phone whose port moved keeps its attached capture.
        let state = match phones.remove(udid) {
            Some(old) => {
                old.task.abort();
                old.state
            }
            None => Arc::new(PhoneState {
                udid: udid.to_string(),
                route: Mutex::new(Route {
                    capture: None,
                    tunnel: None,
                    idle: CancellationToken::new(),
                    held: CancellationToken::new(),
                    hold: 0,
                }),
                seen: AtomicU64::new(0),
                idle_open: AtomicUsize::new(0),
            }),
        };
        let task = tokio::spawn(accept(
            listener,
            state.clone(),
            self.config.clone(),
            self.registry.clone(),
            self.upstream.clone(),
            self.limits,
        ));
        phones.insert(udid.to_string(), Phone { port, state, task });
        Ok(port)
    }

    /// Hand the phone's connections to `capture` until the guard drops. The phone's idle
    /// connections are ended, so what it opens next goes through the capture. Sessions go
    /// through `hold`.
    #[cfg(test)]
    pub fn attach(&self, udid: &str, capture: Arc<Capture>) -> Result<AttachGuard> {
        self.attach_route(udid, Some(capture), None)
    }

    /// Hand the phone's connections to a session's capture, its tunnel, or both, until the guard
    /// drops. Either way the phone's idle connections are ended, so what it opens next is the
    /// session's.
    fn attach_route(
        &self,
        udid: &str,
        capture: Option<Arc<Capture>>,
        tunnel: Option<TunnelDialer>,
    ) -> Result<AttachGuard> {
        if capture.is_none() && tunnel.is_none() {
            bail!("a hold needs a capture or a tunnel");
        }
        if capture.as_ref().is_some_and(|c| c.is_closed()) {
            bail!("the capture has ended");
        }
        let state = match self.phones.lock().unwrap().get(udid) {
            Some(phone) => phone.state.clone(),
            None => bail!("no proxy port is served for this phone"),
        };
        let hold = NEXT_HOLD.fetch_add(1, Ordering::SeqCst);
        let mut route = state.route.lock().unwrap();
        if route.capture.is_some() || route.tunnel.is_some() {
            bail!("the phone is already held by another session");
        }
        route.capture = capture.clone();
        route.tunnel = tunnel;
        route.hold = hold;
        std::mem::replace(&mut route.idle, CancellationToken::new()).cancel();
        drop(route);
        Ok(AttachGuard {
            state,
            capture,
            hold,
        })
    }

    /// Whether the phones' PAC files send private names and addresses through their ports
    /// (`XENON_IOS_CAPTURE_PRIVATE`): a tunnel's staging hosts reach the Node only then.
    pub fn routes_private(&self) -> bool {
        self.config.allow_private
    }

    /// Connections admitted on the phone's port (from its PAC fetcher, inside `allow`).
    pub fn connections_seen(&self, udid: &str) -> u64 {
        self.phones
            .lock()
            .unwrap()
            .get(udid)
            .map_or(0, |p| p.state.seen.load(Ordering::SeqCst))
    }
}

/// iPhone capture on this Node: the phones' record (phones gone 30 days forgotten, and saved),
/// a listener per phone, and the PAC server naming `proxy_host`. An error (the PAC port taken)
/// leaves iOS capture off: no phone is offered that could not reach its PAC file.
pub fn serve(
    config: IosProxyConfig,
    state_path: &std::path::Path,
    proxy_host: String,
    ca_sha256: &str,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<Served> {
    let mut registry =
        Registry::load(&Registry::path_for(state_path))?.with_ports(config.ports.clone());
    registry.prune(now);
    if let Err(e) = registry.save() {
        // A pruned phone not saved comes back at the next start, and is pruned again then.
        tracing::warn!("iOS capture: cannot save the phone record: {e:#}");
    }
    for udid in stale_ca(&registry, ca_sha256) {
        tracing::warn!(
            "iPhone {udid} was set up with an older capture CA; run xenon-node ios-capture-setup --udid {udid} and trust the new profile"
        );
    }
    let registry = Arc::new(Mutex::new(registry));
    let allow_private = config.allow_private;
    let config = Arc::new(config);
    let proxies = PhoneProxies::start(config.clone(), registry.clone());
    let offer = Arc::new(Offer {
        proxies: proxies.clone(),
        registry: registry.clone(),
        ca_sha256: ca_sha256.to_string(),
        offered: Mutex::new(BTreeSet::new()),
        unbound: Mutex::new(HashSet::new()),
    });
    let refresh: crate::ios_proxy::Refresh = {
        let offer = offer.clone();
        Arc::new(move || offer.refresh())
    };
    let pac = crate::ios_proxy::serve_pac(config, registry.clone(), proxy_host, refresh)?;
    // Before any phone is offered, so a phone is never offered a tunnel its PAC cannot carry.
    crate::ios_proxy::note_private(allow_private);
    offer.refresh();
    Ok(Served {
        proxies,
        registry,
        pac,
        offer,
    })
}

/// Phones on record that were set up against a CA other than `ca_sha256`.
fn stale_ca(registry: &Registry, ca_sha256: &str) -> Vec<String> {
    registry
        .udids()
        .into_iter()
        .filter(|udid| {
            registry
                .phone(udid)
                .is_some_and(|p| !p.ca_sha256.is_empty() && p.ca_sha256 != ca_sha256)
        })
        .collect()
}

/// What `serve` started. Dropped, the PAC server stops and no phone is offered.
pub struct Served {
    pub proxies: Arc<PhoneProxies>,
    pub registry: Arc<Mutex<Registry>>,
    pac: JoinHandle<()>,
    offer: Arc<Offer>,
}

impl Served {
    /// Take in phones set up since (the setup command is another process), serve their ports,
    /// and update which phones are offered. Cheap when the record did not change.
    pub fn refresh(&self) {
        self.offer.refresh();
    }
}

impl Drop for Served {
    fn drop(&mut self) {
        self.pac.abort();
        self.offer.withdraw();
    }
}

/// Keeps `ios_proxy::is_set_up` true exactly for the phones this Node can capture.
struct Offer {
    proxies: Arc<PhoneProxies>,
    registry: Arc<Mutex<Registry>>,
    ca_sha256: String,
    /// The phones this Node marked offered: its own to withdraw.
    offered: Mutex<BTreeSet<String>>,
    /// Phones whose port could not be bound, warned about once until it binds.
    unbound: Mutex<HashSet<String>>,
}

impl Offer {
    fn refresh(&self) {
        // One refresh at a time, so two never publish each other's stale view.
        let mut offered = self.offered.lock().unwrap();
        let udids = {
            let mut registry = self.registry.lock().unwrap();
            if let Err(e) = registry.reload_if_changed() {
                tracing::warn!("iOS capture: cannot read the phone record: {e:#}");
            }
            registry.udids()
        };
        for udid in &udids {
            let bound = match self.proxies.ensure(udid) {
                Ok(_) => {
                    self.unbound.lock().unwrap().remove(udid);
                    true
                }
                Err(e) => {
                    if self.unbound.lock().unwrap().insert(udid.clone()) {
                        tracing::warn!(
                            udid,
                            "iOS capture: the phone's proxy port is not served: {e:#}"
                        );
                    }
                    false
                }
            };
            let set_up = bound
                && self
                    .registry
                    .lock()
                    .unwrap()
                    .is_set_up(udid, &self.ca_sha256);
            crate::ios_proxy::note_set_up(udid, set_up);
            if set_up {
                offered.insert(udid.clone());
            } else {
                offered.remove(udid);
            }
        }
        let gone: Vec<String> = offered
            .iter()
            .filter(|udid| !udids.contains(udid))
            .cloned()
            .collect();
        for udid in gone {
            crate::ios_proxy::note_set_up(&udid, false);
            offered.remove(&udid);
        }
    }

    fn withdraw(&self) {
        for udid in std::mem::take(&mut *self.offered.lock().unwrap()) {
            crate::ios_proxy::note_set_up(&udid, false);
        }
    }
}

/// How long a session's end waits, once its capture is closed, for what the capture was serving
/// to wind down: `close` only signals, and an exchange cut mid-answer records itself as its tasks
/// drop. Bounded, since a session's end (and the cleanup after it) waits on this.
const SETTLE: Duration = Duration::from_millis(200);

/// A session's hold on one phone (its capture, its tunnel, or both), from before Appium starts
/// to the session's end. Dropped without `finish` (a failed start), it still lets the phone go.
pub struct PhoneHold {
    guard: AttachGuard,
    proxies: Arc<PhoneProxies>,
    udid: String,
    /// The phone's admitted connections when the session took the phone.
    seen_before: u64,
}

impl PhoneProxies {
    /// Hold the phone for a session (binding its port if need be): with a capture, every
    /// connection is the capture's, the tunnel's hosts dialled through the tunnel; with a tunnel
    /// alone, the tunnel's hosts go through it and every other host is passed as idle.
    pub fn hold(
        self: &Arc<Self>,
        udid: &str,
        capture: Option<Arc<Capture>>,
        tunnel: Option<TunnelDialer>,
    ) -> Result<PhoneHold> {
        if capture.is_none() && tunnel.is_none() {
            bail!("a hold needs a capture or a tunnel");
        }
        self.ensure(udid)?;
        let seen_before = self.connections_seen(udid);
        let guard = self.attach_route(udid, capture.clone(), tunnel)?;
        if let Some(capture) = &capture {
            capture.note_opened_before();
        }
        Ok(PhoneHold {
            guard,
            proxies: self.clone(),
            udid: udid.to_string(),
            seen_before,
        })
    }
}

impl PhoneHold {
    /// End the session's hold: the phone goes back to idle and the HAR (if any) is ready to read.
    pub async fn finish(self) {
        // Counted while still held: a connection after the detach is idle, not the session's.
        let seen = self.proxies.connections_seen(&self.udid);
        let capture = self.guard.capture.clone();
        drop(self.guard);
        // Only a capture has a HAR to settle and to warn in.
        if let Some(capture) = capture {
            tokio::time::sleep(SETTLE).await;
            if seen == self.seen_before {
                capture.warn_no_traffic();
            }
        }
    }
}

impl Drop for PhoneProxies {
    fn drop(&mut self) {
        for phone in self.phones.lock().unwrap().values() {
            phone.task.abort();
        }
    }
}

async fn accept(
    listener: TcpListener,
    state: Arc<PhoneState>,
    config: Arc<IosProxyConfig>,
    registry: Arc<Mutex<Registry>>,
    upstream: Upstream,
    limits: IdleLimits,
) {
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(e) => {
                // Out of descriptors and the like: passing, and the phone's only way out.
                tracing::debug!("iOS capture: accept failed: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        if !admitted(peer.ip(), &state.udid, &config, &registry) {
            // Closed unanswered: nobody else learns this is a proxy, let alone uses it.
            continue;
        }
        state.seen.fetch_add(1, Ordering::SeqCst);
        note_use(&state.udid, &registry);
        let (capture, tunnel, idle_token, held_token) = {
            let route = state.route.lock().unwrap();
            (
                route.capture.clone(),
                route.tunnel.clone(),
                route.idle.clone(),
                route.held.clone(),
            )
        };
        // The tunnel's hosts through it, never dialled from here; every other host as before.
        let (upstream, ends) = match tunnel {
            Some(tunnel) => (Upstream::split(tunnel, upstream.clone()), held_token),
            None => (upstream.clone(), idle_token),
        };
        match capture {
            // Closed just after it was read: `serve_one` ends at once, and the phone retries.
            Some(capture) => {
                tokio::spawn(capture.serve_one(stream, upstream));
            }
            // Idle, or a tunnel alone: what is not the tunnel's is served exactly as idle, its
            // limits included, and ends when the session lets the phone go.
            None => match IdleSlot::take(&state, limits.max_connections) {
                Some(slot) => {
                    tokio::spawn(idle(stream, upstream, ends, slot, limits.timeout));
                }
                // Answered, not reset: the connection was made, so the PAC's `DIRECT` does not
                // apply, and a 503 tells the app why its request failed.
                None => {
                    tracing::debug!("iOS capture: an idle phone holds too many connections");
                    tokio::spawn(too_many(stream));
                }
            },
        };
    }
}

/// An idle phone over its connection cap: a 503, then closed.
async fn too_many(mut stream: TcpStream) {
    use tokio::io::AsyncWriteExt;
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        stream
            .write_all(
                b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .await?;
        stream.shutdown().await
    })
    .await;
}

/// The phone used its port: written down at most hourly (`Registry::note_used`), off the accept
/// loop, so the 30-day prune never forgets a phone in use that seldom refetches its PAC file.
fn note_use(udid: &str, registry: &Arc<Mutex<Registry>>) {
    let due = registry
        .lock()
        .is_ok_and(|mut r| r.note_used(udid, chrono::Utc::now()));
    if due {
        let registry = registry.clone();
        tokio::task::spawn_blocking(move || {
            // Saved from a copy, so no accept loop waits on the file: the Node's own copy takes
            // in what the file gained at its next reload.
            let Some(mut copy) = registry.lock().ok().map(|r| r.clone()) else {
                return;
            };
            if let Err(e) = copy.save() {
                tracing::warn!("iOS capture: cannot save the phone record: {e:#}");
            }
        });
    }
}

/// One of a phone's idle connections, counted until it (and any tunnel it became) is gone.
struct IdleSlot(Arc<PhoneState>);

impl IdleSlot {
    fn take(state: &Arc<PhoneState>, max: usize) -> Option<Self> {
        // Taken, then given back if over: the phone's one accept loop is the only taker.
        if state.idle_open.fetch_add(1, Ordering::SeqCst) >= max {
            state.idle_open.fetch_sub(1, Ordering::SeqCst);
            return None;
        }
        Some(IdleSlot(state.clone()))
    }
}

impl Drop for IdleSlot {
    fn drop(&mut self) {
        self.0.idle_open.fetch_sub(1, Ordering::SeqCst);
    }
}

/// When a connection last moved a byte either way.
struct Activity {
    start: tokio::time::Instant,
    last_ms: AtomicU64,
}

impl Activity {
    fn new() -> Self {
        Activity {
            start: tokio::time::Instant::now(),
            last_ms: AtomicU64::new(0),
        }
    }

    fn touch(&self) {
        let ms = self.start.elapsed().as_millis() as u64;
        self.last_ms.fetch_max(ms, Ordering::Relaxed);
    }

    /// Returns once nothing moved for `timeout`.
    async fn quiet_for(&self, timeout: Duration) {
        loop {
            let last = self.start + Duration::from_millis(self.last_ms.load(Ordering::Relaxed));
            let quiet = last.elapsed();
            if quiet >= timeout {
                return;
            }
            tokio::time::sleep(timeout - quiet).await;
        }
    }
}

/// The phone's side of an idle connection: every byte read or written is activity. It holds the
/// connection's slot, and lives on in the tunnel a `CONNECT` makes of it; dropped, it ends the
/// connection's watchdog.
struct Tracked {
    inner: TcpStream,
    activity: Arc<Activity>,
    _slot: IdleSlot,
    _gone: tokio_util::sync::DropGuard,
}

impl tokio::io::AsyncRead for Tracked {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let polled = std::pin::Pin::new(&mut self.inner).poll_read(cx, buf);
        if buf.filled().len() > before {
            self.activity.touch();
        }
        polled
    }
}

impl tokio::io::AsyncWrite for Tracked {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        let polled = std::pin::Pin::new(&mut self.inner).poll_write(cx, buf);
        if matches!(polled, std::task::Poll::Ready(Ok(n)) if n > 0) {
            self.activity.touch();
        }
        polled
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// Only the phone itself: the address its PAC file was fetched from, inside the lab's network.
/// Read per connection, since a refetch or a reset changes it.
fn admitted(peer: IpAddr, udid: &str, config: &IosProxyConfig, registry: &Mutex<Registry>) -> bool {
    let ip = peer.to_canonical();
    if !config.allow.iter().any(|net| net.contains(&ip)) {
        return false;
    }
    let Ok(registry) = registry.lock() else {
        return false;
    };
    registry
        .phone(udid)
        .and_then(|p| p.pac_addr)
        .is_some_and(|pac| pac.to_canonical() == ip)
}

// ── Idle pass-through ───────────────────────────────────────────────────────────────────────────
//
// No `tracing` event here may carry a host, URL or `Refusal::reason` (which names the host).

async fn idle(
    phone: TcpStream,
    upstream: Upstream,
    attached: CancellationToken,
    slot: IdleSlot,
    timeout: Duration,
) {
    // Ends the connection and the tunnel it may become: on an attach, or when quiet too long.
    let ended = attached.child_token();
    let activity = Arc::new(Activity::new());
    let gone = CancellationToken::new();
    {
        let (ended, activity, gone) = (ended.clone(), activity.clone(), gone.clone());
        tokio::spawn(async move {
            tokio::select! {
                _ = ended.cancelled() => {}
                _ = gone.cancelled() => {}
                _ = activity.quiet_for(timeout) => ended.cancel(),
            }
        });
    }
    let phone = Tracked {
        inner: phone,
        activity,
        _slot: slot,
        _gone: gone.drop_guard(),
    };
    let token = ended.clone();
    let service = service_fn(move |req: Request<Incoming>| {
        let upstream = upstream.clone();
        let token = token.clone();
        async move { Ok::<_, Infallible>(idle_request(req, upstream, token).await) }
    });
    let connection = hyper::server::conn::http1::Builder::new()
        .preserve_header_case(true)
        .serve_connection(TokioIo::new(phone), service)
        .with_upgrades();
    tokio::select! {
        _ = ended.cancelled() => {}
        _ = connection => {}
    }
}

fn answer(status: StatusCode, text: &'static str) -> Response<Body> {
    let mut res = Response::new(
        Full::new(Bytes::from_static(text.as_bytes()))
            .map_err(|never| match never {})
            .boxed(),
    );
    *res.status_mut() = status;
    res.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
    res
}

fn empty() -> Body {
    Empty::new().map_err(|never| match never {}).boxed()
}

fn refused(kind: &'static str) -> Response<Body> {
    tracing::debug!(kind, "iOS capture: an idle phone's connection was not made");
    answer(StatusCode::BAD_GATEWAY, "the Node did not connect\n")
}

async fn idle_request(
    req: Request<Incoming>,
    upstream: Upstream,
    ended: CancellationToken,
) -> Response<Body> {
    if req.method() == Method::CONNECT {
        return idle_connect(req, upstream, ended).await;
    }
    let uri = req.uri();
    let Some(host) = uri
        .host()
        .map(|h| h.trim_start_matches('[').trim_end_matches(']'))
    else {
        return answer(
            StatusCode::BAD_REQUEST,
            "a proxy request needs an absolute URL\n",
        );
    };
    if uri.scheme_str() != Some("http") {
        return answer(
            StatusCode::BAD_REQUEST,
            "only http:// is proxied without CONNECT\n",
        );
    }
    let host = host.to_string();
    let port = uri.port_u16().unwrap_or(80);
    let path = uri
        .path_and_query()
        .map(|p| p.as_str().to_string())
        .unwrap_or_else(|| "/".into());
    let req = req.map(BodyExt::boxed);
    match send_upstream(&upstream, None, &host, port, &path, req, &ended).await {
        Ok(exchange) if exchange.res.status() == StatusCode::SWITCHING_PROTOCOLS => {
            let (parts, _) = exchange.res.into_parts();
            Response::from_parts(parts, empty())
        }
        Ok(exchange) => exchange.res.map(BodyExt::boxed),
        Err(refusal) => refused(refusal.kind),
    }
}

/// Dialled before the phone is answered, so a refused address is a 502 and not a tunnel that
/// closes at once.
async fn idle_connect(
    req: Request<Incoming>,
    upstream: Upstream,
    ended: CancellationToken,
) -> Response<Body> {
    let Some(authority) = req.uri().authority().cloned() else {
        return answer(StatusCode::BAD_REQUEST, "CONNECT needs host:port\n");
    };
    let host = authority
        .host()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let port = authority.port_u16().unwrap_or(443);
    let mut stream = match upstream.dial(&host, port).await {
        Ok((stream, _)) => stream,
        Err(failure) => return refused(failure.kind),
    };
    spawn_until(&ended, async move {
        if let Ok(phone) = hyper::upgrade::on(req).await {
            let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(phone), &mut stream).await;
        }
    });
    Response::new(empty())
}

/// `n` consecutive ports free now, below every OS's ephemeral range and never handed out twice
/// in this process: a port taken from the ephemeral range (or the one after it) is soon given to
/// another test's socket, which then reaches this test's phone.
#[cfg(test)]
pub(crate) fn test_ports(n: u16) -> u16 {
    static NEXT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);
    let base = 20_000 + (std::process::id() % 400) as u16 * 20;
    loop {
        let p = base + NEXT.fetch_add(n, Ordering::SeqCst) % 4_000;
        if (p..p + n).all(|q| std::net::TcpListener::bind(("127.0.0.1", q)).is_ok()) {
            return p;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::{client_config, Capture, CaptureCa, CaptureConfig, OwnGuard};
    use crate::ios_proxy::{IosProxyConfig, Registry};
    use crate::net_tunnel::{FakeRelayEnd, TunnelDialer};
    use rcgen::{BasicConstraints, CertificateParams, IsCa, KeyPair};
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName};
    use std::net::IpAddr;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio_rustls::{TlsAcceptor, TlsConnector};

    const UDID: &str = "00008150-000A1B2C3D4E";
    const LOOPBACK: IpAddr = IpAddr::V4(std::net::Ipv4Addr::LOCALHOST);

    fn config(allow: &str) -> Arc<IosProxyConfig> {
        Arc::new(IosProxyConfig {
            bind: LOOPBACK,
            allow: vec![allow.parse().unwrap()],
            ports: 19100..=19199,
            pac_port: 19099,
            allow_private: true,
        })
    }

    /// A free port; the registry's range is that one port, so the listener takes it.
    fn free_port() -> u16 {
        test_ports(1)
    }

    /// A registry in a temp dir with `UDID` on a free port, its PAC fetched from `pac_addr`.
    fn registry(pac_addr: Option<IpAddr>) -> (Arc<Mutex<Registry>>, u16, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let port = free_port();
        let mut r = Registry::load(&dir.path().join("node.ios-proxy.json"))
            .unwrap()
            .with_ports(port..=port);
        assert_eq!(r.port_for(UDID).unwrap(), port);
        if let Some(addr) = pac_addr {
            r.pac_served(UDID, addr, chrono::Utc::now());
        }
        (Arc::new(Mutex::new(r)), port, dir)
    }

    /// Counts the connections an upstream accepted: proof of whether anything was dialled.
    #[derive(Clone, Default)]
    struct Dials(Arc<AtomicUsize>);
    impl Dials {
        fn count(&self) -> usize {
            self.0.load(Ordering::SeqCst)
        }
    }

    /// Answers one HTTP request with `{"path": "<path>"}` and closes.
    async fn answer(mut s: impl AsyncRead + AsyncWrite + Unpin) {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
            match s.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
            }
        }
        let head = String::from_utf8_lossy(&buf).to_string();
        let path = head.split_whitespace().nth(1).unwrap_or("/").to_string();
        let body = format!("{{\"path\":\"{path}\"}}");
        let res = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = s.write_all(res.as_bytes()).await;
        let _ = s.shutdown().await;
    }

    async fn http_upstream() -> (u16, Dials) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let dials = Dials::default();
        let counted = dials.clone();
        tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                counted.0.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(answer(s));
            }
        });
        (port, dials)
    }

    /// A TLS echo upstream whose certificate comes from its own test CA: a client that trusts
    /// only that CA completes a handshake only with the upstream itself.
    async fn tls_echo_upstream() -> (u16, CertificateDer<'static>, Dials) {
        let ca_key = KeyPair::generate().unwrap();
        let mut ca = CertificateParams::default();
        ca.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        let ca_cert = ca.self_signed(&ca_key).unwrap();
        let leaf_key = KeyPair::generate().unwrap();
        let leaf = CertificateParams::new(vec!["localhost".into()])
            .unwrap()
            .signed_by(&leaf_key, &ca_cert, &ca_key)
            .unwrap();
        let server = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![leaf.der().clone()],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der())),
        )
        .unwrap();
        let acceptor = TlsAcceptor::from(Arc::new(server));
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let dials = Dials::default();
        let counted = dials.clone();
        tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                counted.0.fetch_add(1, Ordering::SeqCst);
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    if let Ok(mut tls) = acceptor.accept(s).await {
                        let mut buf = [0u8; 1024];
                        while let Ok(n) = tls.read(&mut buf).await {
                            if n == 0 || tls.write_all(&buf[..n]).await.is_err() {
                                break;
                            }
                            let _ = tls.flush().await;
                        }
                    }
                });
            }
        });
        (port, ca_cert.der().clone(), dials)
    }

    /// Sends `head` to the proxy and reads until the response head ends, or the proxy closes.
    /// Returns the head and the stream (for a tunnel).
    async fn ask(proxy: u16, head: &str) -> (String, TcpStream) {
        let mut s = TcpStream::connect(("127.0.0.1", proxy)).await.unwrap();
        // A refused connection may be reset before or after the write: either way, no answer.
        let _ = s.write_all(head.as_bytes()).await;
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let read = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match s.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        buf.extend_from_slice(&chunk[..n]);
                        if buf.windows(4).any(|w| w == b"\r\n\r\n") && !head.starts_with("GET") {
                            break;
                        }
                    }
                }
            }
        })
        .await;
        assert!(read.is_ok(), "the proxy neither answered nor closed");
        (String::from_utf8_lossy(&buf).to_string(), s)
    }

    /// Loopback upstreams reachable: the own-address guard off.
    fn unguarded(config: Arc<IosProxyConfig>, registry: Arc<Mutex<Registry>>) -> Arc<PhoneProxies> {
        PhoneProxies::start_guarded_by(config, registry, OwnGuard::Off)
    }

    /// Answers every request on a connection with `{"n":<count>}`, keeping it open.
    async fn keepalive_upstream() -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let mut n = 0;
                    loop {
                        while let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            buf.drain(..end + 4);
                            n += 1;
                            let body = format!("{{\"n\":{n}}}");
                            let res = format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                                body.len()
                            );
                            if s.write_all(res.as_bytes()).await.is_err() {
                                return;
                            }
                        }
                        match s.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(k) => buf.extend_from_slice(&chunk[..k]),
                        }
                    }
                });
            }
        });
        port
    }

    /// Reads one `{"n":..}` answer (head and body) off a kept-alive connection.
    async fn read_answer(s: &mut (impl AsyncRead + Unpin)) -> String {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 1024];
        while !buf.ends_with(b"}") {
            let n = tokio::time::timeout(Duration::from_secs(10), s.read(&mut chunk))
                .await
                .expect("an answer")
                .unwrap();
            assert!(n > 0, "closed before answering");
            buf.extend_from_slice(&chunk[..n]);
        }
        String::from_utf8_lossy(&buf).to_string()
    }

    /// The connection was ended by the proxy: a read finds its end (or a reset).
    async fn assert_closed(s: &mut (impl AsyncRead + Unpin), what: &str) {
        let mut chunk = [0u8; 64];
        let read = tokio::time::timeout(Duration::from_secs(5), s.read(&mut chunk)).await;
        match read {
            Ok(Ok(0)) | Ok(Err(_)) => {}
            Ok(Ok(n)) => panic!("{what}: still open, read {n} bytes"),
            Err(_) => panic!("{what}: still open after 5 s"),
        }
    }

    fn keepalive_get(url: &str) -> String {
        format!("GET {url} HTTP/1.1\r\nHost: x\r\n\r\n")
    }

    fn connect_head(target: &str) -> String {
        format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n")
    }

    fn get_head(url: &str) -> String {
        format!("GET {url} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
    }

    async fn capture() -> Arc<Capture> {
        let dir = tempfile::tempdir().unwrap();
        let ca = CaptureCa::load_or_create(&dir.path().join("node.json")).unwrap();
        let config = CaptureConfig {
            capture_bodies: true,
            body_limit: 4096,
            buffer: 100,
            include: vec![],
            exclude: vec![],
            mocks: vec![],
            allow_private: true,
            user_ca: false,
        };
        Capture::new("s1", config, ca, client_config(&[]).unwrap()).unwrap()
    }

    #[tokio::test]
    async fn idle_connect_is_passed_through_untouched() {
        let (up, upstream_ca, dials) = tls_echo_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        let (head, stream) = ask(port, &connect_head(&format!("localhost:{up}"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        // Trusting only the upstream's CA: the handshake completes only if nothing between
        // answered for it.
        let mut roots = rustls::RootCertStore::empty();
        roots.add(upstream_ca).unwrap();
        let client = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
        let mut tls = TlsConnector::from(Arc::new(client))
            .connect(ServerName::try_from("localhost").unwrap(), stream)
            .await
            .expect("the upstream's own certificate, untouched");
        tls.write_all(b"ping through the phone's proxy")
            .await
            .unwrap();
        let mut buf = [0u8; 64];
        let n = tls.read(&mut buf).await.unwrap();
        assert_eq!(&buf[..n], b"ping through the phone's proxy");
        assert_eq!(dials.count(), 1);
        assert_eq!(proxies.connections_seen(UDID), 1);
    }

    #[tokio::test]
    async fn idle_plain_http_is_forwarded() {
        let (up, dials) = http_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let _proxies = unguarded(config("127.0.0.0/8"), registry);
        let (answer, _) = ask(port, &get_head(&format!("http://localhost:{up}/hello?x=1"))).await;
        assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
        assert!(answer.contains("\"path\":\"/hello?x=1\""), "{answer}");
        assert_eq!(dials.count(), 1);
    }

    /// Everything the Node logs, at every level, while the test runs on this thread.
    #[derive(Clone, Default)]
    struct Logs(Arc<Mutex<Vec<u8>>>);
    impl std::io::Write for Logs {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// Everything logged on this thread until the returned guards drop.
    fn record_logs() -> (Logs, (tracing::Dispatch, tracing::subscriber::DefaultGuard)) {
        let logs = Logs::default();
        let writer = logs.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::TRACE)
            .without_time()
            .with_ansi(false)
            .with_writer(move || writer.clone())
            .finish();
        // With one dispatcher registered, tracing-core asks only the registering thread's
        // default whether a new callsite is interesting: another test's thread meeting one of
        // these first would cache it as never. A second live dispatcher makes it ask them all.
        let second = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
        let logging = tracing::subscriber::set_default(subscriber);
        tracing::callsite::rebuild_interest_cache();
        (logs, (second, logging))
    }

    #[tokio::test]
    async fn idle_logs_no_host() {
        let (logs, _logging) = record_logs();

        let (http_up, _) = http_upstream().await;
        let (tls_up, _, _) = tls_echo_upstream().await;
        let closed = free_port();
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let _proxies = unguarded(config("127.0.0.0/8"), registry);
        // A tunnel, a forwarded request, and the error paths: a dial that fails and one refused.
        let (head, _) = ask(port, &connect_head(&format!("localhost:{tls_up}"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        let (head, _) = ask(
            port,
            &get_head(&format!("http://localhost:{http_up}/zq-secret-path")),
        )
        .await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        let (head, _) = ask(port, &connect_head(&format!("localhost:{closed}"))).await;
        assert!(head.starts_with("HTTP/1.1 502"), "{head}");
        let (head, _) = ask(
            port,
            &get_head(&format!("http://localhost:{closed}/zq-secret-path")),
        )
        .await;
        assert!(head.starts_with("HTTP/1.1 502"), "{head}");
        let (guarded_registry, guarded_port, _dir2) = self::registry(Some(LOOPBACK));
        let _guarded = PhoneProxies::start(config("127.0.0.0/8"), guarded_registry);
        let (head, _) = ask(
            guarded_port,
            &get_head(&format!("http://localhost:{http_up}/zq-secret-path")),
        )
        .await;
        assert!(head.starts_with("HTTP/1.1 502"), "{head}");
        tokio::time::sleep(Duration::from_millis(100)).await;

        let text = String::from_utf8_lossy(&logs.0.lock().unwrap()).to_string();
        assert!(
            !text.is_empty(),
            "the subscriber saw no event: the test proves nothing"
        );
        for secret in [
            "localhost".to_string(),
            "zq-secret-path".to_string(),
            http_up.to_string(),
            tls_up.to_string(),
            closed.to_string(),
        ] {
            assert!(!text.contains(&secret), "{secret} logged:\n{text}");
        }
    }

    #[tokio::test]
    async fn port_refuses_an_address_other_than_the_pac_fetcher() {
        let (up, dials) = http_upstream().await;
        let url = format!("http://localhost:{up}/");
        // The PAC was fetched from another address.
        let (registry_a, port_a, _a) = registry(Some("127.0.0.2".parse().unwrap()));
        let a = unguarded(config("127.0.0.0/8"), registry_a);
        // No PAC fetched at all: nobody may use the port.
        let (registry_b, port_b, _b) = registry(None);
        let b = unguarded(config("127.0.0.0/8"), registry_b);
        // The fetcher, but outside the allowed network.
        let (registry_c, port_c, _c) = registry(Some(LOOPBACK));
        let c = unguarded(config("10.0.0.0/8"), registry_c);
        for port in [port_a, port_b, port_c] {
            let (answer, _) = ask(port, &get_head(&url)).await;
            assert_eq!(answer, "", "port {port} answered");
            let (answer, _) = ask(port, &connect_head(&format!("localhost:{up}"))).await;
            assert_eq!(answer, "", "port {port} answered");
        }
        assert_eq!(dials.count(), 0, "the upstream was dialled");
        for proxies in [a, b, c] {
            assert_eq!(proxies.connections_seen(UDID), 0);
        }
    }

    #[tokio::test]
    async fn idle_refuses_the_nodes_own_address() {
        let (up, dials) = http_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        // The production listener: the Node's own addresses (loopback among them) refused even
        // with private addresses allowed.
        let _proxies = PhoneProxies::start(config("127.0.0.0/8"), registry);
        for target in ["127.0.0.1", "localhost"] {
            let (head, _) = ask(port, &connect_head(&format!("{target}:{up}"))).await;
            assert!(head.starts_with("HTTP/1.1 502"), "{head}");
            let (head, _) = ask(port, &get_head(&format!("http://{target}:{up}/"))).await;
            assert!(head.starts_with("HTTP/1.1 502"), "{head}");
        }
        assert_eq!(dials.count(), 0, "the upstream was dialled");
    }

    #[tokio::test]
    async fn a_capture_on_the_phone_refuses_the_nodes_own_address() {
        let (up, dials) = http_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = PhoneProxies::start(config("127.0.0.0/8"), registry);
        let capture = capture().await;
        let _attached = proxies.attach(UDID, capture.clone()).unwrap();
        let (head, _) = ask(port, &get_head(&format!("http://127.0.0.1:{up}/"))).await;
        assert!(head.starts_with("HTTP/1.1 502"), "{head}");
        assert_eq!(dials.count(), 0, "the upstream was dialled");
        let entries = capture.entries();
        assert_eq!(entries.len(), 1);
        assert_eq!(
            entries[0].failure.as_ref().map(|f| f.kind),
            Some("refused_address")
        );
    }

    #[tokio::test]
    async fn attach_hands_new_connections_to_the_capture_and_detach_returns_them() {
        let (up, dials) = http_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        let capture = capture().await;
        let attached = proxies.attach(UDID, capture.clone()).unwrap();
        // One capture at a time on a phone.
        assert!(proxies.attach(UDID, capture.clone()).is_err());
        let url = format!("http://localhost:{up}/captured");
        let (head, _) = ask(port, &get_head(&url)).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(capture.entries().len(), 1);
        assert_eq!(capture.entries()[0].url, url);

        drop(attached);
        let (head, _) = ask(port, &get_head(&format!("http://localhost:{up}/idle"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(capture.entries().len(), 1, "an idle request was recorded");
        assert_eq!(dials.count(), 2);
        assert_eq!(proxies.connections_seen(UDID), 2);

        // A detached capture is closed for good; the phone takes a new one.
        assert!(capture.is_closed());
        assert!(proxies.attach(UDID, capture).is_err());
        drop(proxies.attach(UDID, self::capture().await).unwrap());
    }

    #[tokio::test]
    async fn detach_ends_the_captures_open_connections() {
        let up = keepalive_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        let capture = capture().await;
        let attached = proxies.attach(UDID, capture.clone()).unwrap();
        // A keep-alive connection, answered and recorded once.
        let mut kept = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let url = format!("http://localhost:{up}/kept");
        kept.write_all(keepalive_get(&url).as_bytes())
            .await
            .unwrap();
        assert!(read_answer(&mut kept).await.contains("{\"n\":1}"));
        // A CONNECT the capture took (it waits for the phone's TLS): a task Capture spawned.
        let (head, mut tunnel) = ask(port, &connect_head(&format!("localhost:{up}"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(capture.entries().len(), 1);

        drop(attached);
        assert_closed(&mut kept, "the keep-alive connection").await;
        assert_closed(&mut tunnel, "the CONNECT tunnel").await;
        assert_eq!(capture.entries().len(), 1, "recorded after the session");
    }

    #[tokio::test]
    async fn attach_ends_the_phones_idle_connections() {
        let up = keepalive_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        let mut kept = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let url = format!("http://localhost:{up}/idle");
        kept.write_all(keepalive_get(&url).as_bytes())
            .await
            .unwrap();
        assert!(read_answer(&mut kept).await.contains("{\"n\":1}"));
        let (head, mut tunnel) = ask(port, &connect_head(&format!("localhost:{up}"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        // The raw tunnel works: a request through it reaches the upstream.
        tunnel
            .write_all(keepalive_get("/through").as_bytes())
            .await
            .unwrap();
        assert!(read_answer(&mut tunnel).await.contains("{\"n\":1}"));

        let capture = capture().await;
        let _attached = proxies.attach(UDID, capture.clone()).unwrap();
        assert_closed(&mut kept, "the idle keep-alive connection").await;
        assert_closed(&mut tunnel, "the idle tunnel").await;
        // The phone's next connection is the capture's.
        let (head, _) = ask(port, &get_head(&format!("http://localhost:{up}/again"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(capture.entries().len(), 1);
    }

    /// A non-loopback IPv4 address of this machine, to reach a test upstream through the guard.
    fn lan_address() -> Option<IpAddr> {
        crate::ios_proxy::own_addresses()
            .ok()?
            .into_iter()
            .find(|ip| match ip {
                IpAddr::V4(v4) => !v4.is_loopback() && !v4.is_link_local(),
                IpAddr::V6(_) => false,
            })
    }

    #[tokio::test]
    async fn the_guard_lets_through_an_address_not_the_nodes() {
        let Some(lan) = lan_address() else {
            eprintln!(
                "SKIPPED the_guard_lets_through_an_address_not_the_nodes: this machine has no non-loopback IPv4 address"
            );
            return;
        };
        let l = TcpListener::bind((lan, 0)).await.unwrap();
        let up = l.local_addr().unwrap().port();
        let dials = Dials::default();
        let counted = dials.clone();
        tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                counted.0.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(answer(s));
            }
        });
        let url = format!("http://{lan}:{up}/guarded");
        // The guard runs for real, with an own list that does not hold the upstream.
        let (registry_a, port_a, _a) = registry(Some(LOOPBACK));
        let unrelated = OwnGuard::Fixed(vec!["192.0.2.1".parse().unwrap()]);
        let _a_proxies =
            PhoneProxies::start_guarded_by(config("127.0.0.0/8"), registry_a, unrelated);
        let (head, _) = ask(port_a, &get_head(&url)).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        let (head, _) = ask(port_a, &connect_head(&format!("{lan}:{up}"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        // The proxy's connect can return before the upstream's accept loop has counted it.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(dials.count(), 2);
        // The same address, listed as the Node's own: refused, idle and captured.
        let (registry_b, port_b, _b) = registry(Some(LOOPBACK));
        let own = OwnGuard::Fixed(vec![lan]);
        let b = PhoneProxies::start_guarded_by(config("127.0.0.0/8"), registry_b, own);
        let (head, _) = ask(port_b, &get_head(&url)).await;
        assert!(head.starts_with("HTTP/1.1 502"), "{head}");
        let _attached = b.attach(UDID, capture().await).unwrap();
        let (head, _) = ask(port_b, &get_head(&url)).await;
        assert!(head.starts_with("HTTP/1.1 502"), "{head}");
        assert_eq!(dials.count(), 2, "an own address was dialled");
    }

    /// Two consecutive free ports, for a range that holds two phones.
    fn two_free_ports() -> u16 {
        test_ports(2)
    }

    #[tokio::test]
    async fn start_binds_known_phones_and_ensure_binds_a_new_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        let first = two_free_ports();
        let mut r = Registry::load(&path).unwrap().with_ports(first..=first + 1);
        r.port_for(UDID).unwrap();
        let registry = Arc::new(Mutex::new(r));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        TcpStream::connect(("127.0.0.1", first))
            .await
            .expect("the known phone's port is listening");
        // Not bound yet: nothing to attach to.
        let new = "00008150-0000NEWPHONE";
        assert!(proxies.attach(new, capture().await).is_err());
        assert_eq!(proxies.ensure(new).unwrap(), first + 1);
        assert_eq!(proxies.ensure(new).unwrap(), first + 1, "bound once");
        assert_eq!(proxies.ensure(UDID).unwrap(), first);
        TcpStream::connect(("127.0.0.1", first + 1))
            .await
            .expect("the new phone's port is listening");
        drop(proxies.attach(new, capture().await).unwrap());
        // The new port is on record, so it survives a restart.
        let saved = Registry::load(&path).unwrap();
        assert_eq!(saved.phone(new).map(|p| p.port), Some(first + 1));
    }

    #[tokio::test]
    async fn two_phones_capture_into_their_own_sessions() {
        let (up, dials) = http_upstream().await;
        let dir = tempfile::tempdir().unwrap();
        let first = two_free_ports();
        let other = "00008150-0000SECONDPHONE";
        let mut r = Registry::load(&dir.path().join("node.ios-proxy.json"))
            .unwrap()
            .with_ports(first..=first + 1);
        assert_eq!(r.port_for(UDID).unwrap(), first);
        assert_eq!(r.port_for(other).unwrap(), first + 1);
        // Both phones on this machine's loopback, as two phones behind one address would be.
        r.pac_served(UDID, LOOPBACK, chrono::Utc::now());
        r.pac_served(other, LOOPBACK, chrono::Utc::now());
        let proxies = unguarded(config("127.0.0.0/8"), Arc::new(Mutex::new(r)));
        let (a, b) = (capture().await, capture().await);
        let _a = proxies.attach(UDID, a.clone()).unwrap();
        let _b = proxies.attach(other, b.clone()).unwrap();
        let url_a = format!("http://localhost:{up}/a");
        let url_b = format!("http://localhost:{up}/b");
        assert!(ask(first, &get_head(&url_a))
            .await
            .0
            .starts_with("HTTP/1.1 200"));
        assert!(ask(first + 1, &get_head(&url_b))
            .await
            .0
            .starts_with("HTTP/1.1 200"));
        tokio::time::sleep(Duration::from_millis(100)).await;
        let urls = |c: &Capture| c.entries().into_iter().map(|e| e.url).collect::<Vec<_>>();
        assert_eq!(urls(&a), vec![url_a]);
        assert_eq!(urls(&b), vec![url_b]);
        assert_eq!(dials.count(), 2);
        assert_eq!(proxies.connections_seen(UDID), 1);
        assert_eq!(proxies.connections_seen(other), 1);
    }

    /// A Node restarted mid-session finds its phones idle: nothing in the saved record attaches a
    /// capture, so their traffic passes through and no session sees it.
    #[tokio::test]
    async fn restart_comes_back_idle() {
        let (up, dials) = http_upstream().await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        let port = free_port();
        {
            let mut r = Registry::load(&path).unwrap().with_ports(port..=port);
            r.port_for(UDID).unwrap();
            r.pac_served(UDID, LOOPBACK, chrono::Utc::now());
            r.save().unwrap();
        }
        let saved = Registry::load(&path).unwrap().with_ports(port..=port);
        let proxies = unguarded(config("127.0.0.0/8"), Arc::new(Mutex::new(saved)));
        let (head, _) = ask(port, &get_head(&format!("http://localhost:{up}/after"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        assert_eq!(dials.count(), 1);
        assert_eq!(proxies.connections_seen(UDID), 1);
        // Nothing was attached: a session's capture can take the phone.
        drop(proxies.attach(UDID, capture().await).unwrap());
    }

    #[tokio::test]
    async fn a_phone_capture_records_its_session_and_says_what_it_left_out() {
        let (up, _dials) = http_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        // The phone was busy before the session: that does not count as the session's traffic.
        let (head, _) = ask(port, &get_head(&format!("http://localhost:{up}/before"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        let capture = capture().await;
        let run = proxies.hold(UDID, Some(capture.clone()), None).unwrap();
        let url = format!("http://localhost:{up}/during");
        let (head, _) = ask(port, &get_head(&url)).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        run.finish().await;
        assert!(capture.is_closed());
        let har = capture.har();
        assert_eq!(har["log"]["entries"].as_array().unwrap().len(), 1);
        assert_eq!(har["log"]["entries"][0]["request"]["url"], url);
        assert_eq!(har["log"]["comment"], crate::capture::OPENED_BEFORE);
        // Detached: the phone's next request is nobody's.
        let (head, _) = ask(port, &get_head(&format!("http://localhost:{up}/after"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(capture.entries().len(), 1);
    }

    #[tokio::test]
    async fn a_phone_capture_nothing_reached_warns_in_its_har() {
        let (up, _dials) = http_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        let (head, _) = ask(port, &get_head(&format!("http://localhost:{up}/before"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        let capture = capture().await;
        proxies
            .hold(UDID, Some(capture.clone()), None)
            .unwrap()
            .finish()
            .await;
        assert_eq!(
            capture.har()["log"]["comment"],
            format!(
                "{} {}",
                crate::capture::NO_TRAFFIC,
                crate::capture::OPENED_BEFORE
            )
        );
    }

    /// Asks the proxy `head` while the tunnel's far end accepts the one OPEN it should see.
    /// Returns the proxy's answer and the target the OPEN named.
    async fn ask_through(
        proxy: u16,
        head: &str,
        relay: &mut FakeRelayEnd,
    ) -> ((String, TcpStream), String) {
        let far_end = async {
            let (id, target) = tokio::time::timeout(Duration::from_secs(10), relay.next_open())
                .await
                .expect("an OPEN through the tunnel");
            relay.accept(id);
            target
        };
        tokio::join!(ask(proxy, head), far_end)
    }

    #[tokio::test]
    async fn a_held_tunnel_relays_allowed_connects_and_never_dials_them_direct() {
        // The tunnel's host is also reachable direct: only a direct dial would reach `dials`.
        let (up, dials) = http_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        let allowed = format!("localhost:{up}");
        let (tunnel, mut relay) = TunnelDialer::fake(&[allowed.as_str()]);
        let _held = proxies.hold(UDID, None, Some(tunnel)).unwrap();
        let ((head, _), target) = ask_through(port, &connect_head(&allowed), &mut relay).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        assert_eq!(target, allowed);
        assert_eq!(
            dials.count(),
            0,
            "an allowed host was dialled from the Node"
        );
    }

    #[tokio::test]
    async fn a_held_tunnel_passes_other_hosts_as_idle_and_logs_nothing() {
        let (logs, _logging) = record_logs();
        let (http_up, http_dials) = http_upstream().await;
        let (tls_up, _, tls_dials) = tls_echo_upstream().await;
        let closed = free_port();
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        let (tunnel, mut relay) = TunnelDialer::fake(&["staging.internal:443"]);
        let _held = proxies.hold(UDID, None, Some(tunnel)).unwrap();
        let (head, _) = ask(port, &connect_head(&format!("localhost:{tls_up}"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        let (head, _) = ask(
            port,
            &get_head(&format!("http://localhost:{http_up}/zq-secret-path")),
        )
        .await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        let (head, _) = ask(port, &connect_head(&format!("localhost:{closed}"))).await;
        assert!(head.starts_with("HTTP/1.1 502"), "{head}");
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(tls_dials.count(), 1);
        assert_eq!(http_dials.count(), 1);
        assert!(relay.saw_nothing(), "the tunnel was asked for another host");

        let text = String::from_utf8_lossy(&logs.0.lock().unwrap()).to_string();
        assert!(
            !text.is_empty(),
            "the subscriber saw no event: the test proves nothing"
        );
        for secret in [
            "localhost".to_string(),
            "zq-secret-path".to_string(),
            http_up.to_string(),
            tls_up.to_string(),
            closed.to_string(),
        ] {
            assert!(!text.contains(&secret), "{secret} logged:\n{text}");
        }
    }

    #[tokio::test]
    async fn a_closed_relay_answers_502_and_never_dials_direct() {
        let (up, dials) = http_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        let allowed = format!("localhost:{up}");
        let (tunnel, relay) = TunnelDialer::fake(&[allowed.as_str()]);
        relay.close();
        let held = proxies.hold(UDID, None, Some(tunnel.clone())).unwrap();
        let (head, _) = ask(port, &connect_head(&allowed)).await;
        assert!(head.starts_with("HTTP/1.1 502"), "{head}");
        let (head, _) = ask(port, &get_head(&format!("http://{allowed}/"))).await;
        assert!(head.starts_with("HTTP/1.1 502"), "{head}");
        held.finish().await;

        // With a capture as well: the same refusal, recorded as the tunnel's.
        let capture = capture().await;
        let held = proxies
            .hold(UDID, Some(capture.clone()), Some(tunnel))
            .unwrap();
        let (head, _) = ask(port, &get_head(&format!("http://{allowed}/"))).await;
        assert!(head.starts_with("HTTP/1.1 502"), "{head}");
        held.finish().await;
        assert_eq!(
            capture.entries()[0].failure.as_ref().map(|f| f.kind),
            Some("tunnel")
        );
        assert_eq!(
            dials.count(),
            0,
            "an allowed host was dialled from the Node"
        );
    }

    #[tokio::test]
    async fn hold_ends_the_phones_idle_connections() {
        let up = keepalive_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        let mut kept = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        kept.write_all(keepalive_get(&format!("http://localhost:{up}/idle")).as_bytes())
            .await
            .unwrap();
        assert!(read_answer(&mut kept).await.contains("{\"n\":1}"));
        let (head, mut tunnel) = ask(port, &connect_head(&format!("localhost:{up}"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");

        let (dialer, mut relay) = TunnelDialer::fake(&["staging.internal:443"]);
        let _held = proxies.hold(UDID, None, Some(dialer)).unwrap();
        assert_closed(&mut kept, "the idle keep-alive connection").await;
        assert_closed(&mut tunnel, "the idle tunnel").await;
        // A host not in the tunnel is still reached, as idle.
        let (head, _) = ask(port, &get_head(&format!("http://localhost:{up}/again"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        assert!(relay.saw_nothing());
    }

    #[tokio::test]
    async fn detach_ends_tunnel_connections_and_the_next_is_idle() {
        let up = keepalive_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        let allowed = format!("localhost:{up}");
        let (dialer, mut relay) = TunnelDialer::fake(&[allowed.as_str()]);
        let held = proxies.hold(UDID, None, Some(dialer)).unwrap();
        // One connection through the tunnel, one to a host outside it.
        let ((head, mut tunnelled), _) =
            ask_through(port, &connect_head(&allowed), &mut relay).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        let other = keepalive_upstream().await;
        let mut kept = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        kept.write_all(keepalive_get(&format!("http://127.0.0.1:{other}/kept")).as_bytes())
            .await
            .unwrap();
        assert!(read_answer(&mut kept).await.contains("{\"n\":1}"));

        held.finish().await;
        assert_closed(&mut tunnelled, "the tunnelled connection").await;
        assert_closed(&mut kept, "the session's other connection").await;
        // Detached: the tunnel's host is the phone's own again, dialled direct as idle.
        let (head, mut direct) = ask(port, &connect_head(&allowed)).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        direct
            .write_all(keepalive_get("/through").as_bytes())
            .await
            .unwrap();
        assert!(read_answer(&mut direct).await.contains("{\"n\":1}"));
    }

    #[tokio::test]
    async fn tunnel_and_capture_record_allowed_hosts_through_the_tunnel() {
        let (up, dials) = http_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        let (dialer, mut relay) = TunnelDialer::fake(&["staging.internal:80"]);
        let capture = capture().await;
        let held = proxies
            .hold(UDID, Some(capture.clone()), Some(dialer))
            .unwrap();
        let far_end = async {
            let (id, target) = tokio::time::timeout(Duration::from_secs(10), relay.next_open())
                .await
                .expect("an OPEN through the tunnel");
            relay.accept(id);
            // Answered once asked: an answer before the request is one the client never wanted.
            let request = relay.next_data(id).await;
            assert!(request.starts_with(b"GET /private "), "{request:?}");
            let body = "{\"from\":\"tunnel\"}";
            relay.send(
                id,
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            );
            relay.send(id, &[]);
            target
        };
        let tunnelled = "http://staging.internal/private";
        let head = get_head(tunnelled);
        let ((answer, _), target) = tokio::join!(ask(port, &head), far_end);
        assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
        assert!(answer.contains("{\"from\":\"tunnel\"}"), "{answer}");
        assert_eq!(target, "staging.internal:80");
        let direct = format!("http://localhost:{up}/public");
        let (answer, _) = ask(port, &get_head(&direct)).await;
        assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
        assert_eq!(dials.count(), 1);
        held.finish().await;

        let har = capture.har();
        let entries = har["log"]["entries"].as_array().unwrap();
        let timings = |url: &str| {
            entries
                .iter()
                .find(|e| e["request"]["url"] == url)
                .unwrap_or_else(|| panic!("{url} not recorded: {har}"))["timings"]
                .clone()
        };
        // No name lookup here for the tunnel's host: its far end looks it up.
        assert_eq!(timings(tunnelled)["dns"], -1);
        assert!(timings(&direct)["dns"].as_f64().unwrap() >= 0.0);
    }

    /// A session with both a capture and a tunnel: a connection the capture passes through to
    /// the tunnel (a host it does not record) is the session's, and ends with it.
    #[tokio::test]
    async fn finish_closes_a_tunnelled_connect_of_a_capture_and_tunnel_session() {
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        let (dialer, mut relay) = TunnelDialer::fake(&["staging.internal:443"]);
        let dir = tempfile::tempdir().unwrap();
        let ca = CaptureCa::load_or_create(&dir.path().join("node.json")).unwrap();
        let config = CaptureConfig {
            capture_bodies: false,
            body_limit: 4096,
            buffer: 100,
            include: vec![],
            exclude: vec!["staging.internal".into()],
            mocks: vec![],
            allow_private: true,
            user_ca: false,
        };
        let capture = Capture::new("s1", config, ca, client_config(&[]).unwrap()).unwrap();
        let held = proxies.hold(UDID, Some(capture), Some(dialer)).unwrap();
        let ((head, mut tunnelled), target) =
            ask_through(port, &connect_head("staging.internal:443"), &mut relay).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        assert_eq!(target, "staging.internal:443");
        held.finish().await;
        assert_closed(&mut tunnelled, "the tunnelled CONNECT").await;
    }

    #[tokio::test]
    async fn a_second_hold_is_refused() {
        let (registry, _port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        assert!(proxies.hold(UDID, None, None).is_err(), "a hold of nothing");
        let (dialer, _relay) = TunnelDialer::fake(&["staging.internal:443"]);
        let held = proxies.hold(UDID, None, Some(dialer.clone())).unwrap();
        let refused = proxies
            .hold(UDID, Some(capture().await), None)
            .err()
            .expect("a second hold");
        assert!(
            refused
                .to_string()
                .contains("already held by another session"),
            "{refused}"
        );
        assert!(proxies.hold(UDID, None, Some(dialer.clone())).is_err());
        held.finish().await;
        // Let go: the next session holds the phone.
        proxies
            .hold(UDID, Some(capture().await), Some(dialer))
            .unwrap()
            .finish()
            .await;
    }

    #[tokio::test]
    async fn serving_forgets_phones_gone_a_month_and_binds_the_rest() {
        let _flag = crate::ios_proxy::PRIVATE_FLAG_TEST.lock().await;
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("node.json");
        let first = two_free_ports();
        let now = chrono::Utc::now();
        let gone = "00008150-0000GONEPHONE";
        {
            let mut r = Registry::load(&Registry::path_for(&state))
                .unwrap()
                .with_ports(first..=first + 1);
            r.port_for(UDID).unwrap();
            r.port_for(gone).unwrap();
            r.pac_served(UDID, LOOPBACK, now);
            r.pac_served(gone, LOOPBACK, now - chrono::Duration::days(40));
            r.save().unwrap();
        }
        let pac_port = test_ports(1);
        let mut config = (*config("127.0.0.0/8")).clone();
        config.ports = first..=first + 1;
        config.pac_port = pac_port;
        let served = serve(config, &state, "lab.local".into(), "ca", now).unwrap();
        let registry = served.registry.clone();
        assert_eq!(registry.lock().unwrap().udids(), vec![UDID.to_string()]);
        let saved = Registry::load(&Registry::path_for(&state)).unwrap();
        assert_eq!(saved.udids(), vec![UDID.to_string()]);
        TcpStream::connect(("127.0.0.1", first))
            .await
            .expect("the phone's port is listening");
        let mut answered = false;
        for _ in 0..50 {
            if TcpStream::connect(("127.0.0.1", pac_port)).await.is_ok() {
                answered = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(answered, "the PAC server is not listening");
        drop(served);
    }

    #[tokio::test]
    async fn dropping_the_proxies_closes_the_ports() {
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = unguarded(config("127.0.0.0/8"), registry);
        drop(proxies);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    }

    // ── Serving: what the Node offers ─────────────────────────────────────────────────────────

    /// `serve`'s configuration on loopback: phones' ports from a fresh test range, its own PAC port.
    fn serving(phones: u16) -> (IosProxyConfig, u16) {
        let base = test_ports(phones + 1);
        let config = IosProxyConfig {
            bind: LOOPBACK,
            allow: vec!["127.0.0.0/8".parse().unwrap()],
            ports: base + 1..=base + phones,
            pac_port: base,
            allow_private: true,
        };
        (config, base)
    }

    async fn fetch_pac(port: u16, udid: &str, token: &str) -> String {
        let mut s = TcpStream::connect((LOOPBACK, port)).await.unwrap();
        s.write_all(format!("GET /ios/{udid}/{token}.pac HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out).await;
        out
    }

    #[tokio::test]
    async fn a_pac_port_taken_turns_ios_capture_off() {
        let _flag = crate::ios_proxy::PRIVATE_FLAG_TEST.lock().await;
        let (config, pac_port) = serving(1);
        let _taken = std::net::TcpListener::bind((LOOPBACK, pac_port)).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("node.json");
        let udid = "SERVE-PAC-TAKEN";
        let path = Registry::path_for(&state);
        Registry::reset_on_disk(&path, config.ports.clone(), udid, "ca").unwrap();
        let mut r = Registry::load(&path).unwrap();
        r.pac_served(udid, LOOPBACK, chrono::Utc::now());
        r.save().unwrap();
        assert!(serve(config, &state, "mac.local".into(), "ca", chrono::Utc::now()).is_err());
        assert!(!crate::ios_proxy::is_set_up(udid));
    }

    #[tokio::test]
    async fn a_phone_whose_port_cannot_be_bound_is_not_offered() {
        let _flag = crate::ios_proxy::PRIVATE_FLAG_TEST.lock().await;
        let (config, _) = serving(1);
        let phone_port = *config.ports.start();
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("node.json");
        let udid = "SERVE-PORT-TAKEN";
        let path = Registry::path_for(&state);
        Registry::reset_on_disk(&path, config.ports.clone(), udid, "ca").unwrap();
        let mut r = Registry::load(&path).unwrap();
        r.pac_served(udid, LOOPBACK, chrono::Utc::now());
        r.save().unwrap();
        let taken = std::net::TcpListener::bind((LOOPBACK, phone_port)).unwrap();
        let served = serve(config, &state, "mac.local".into(), "ca", chrono::Utc::now()).unwrap();
        assert!(!crate::ios_proxy::is_set_up(udid));
        // Freed, the next refresh binds it and offers the phone.
        drop(taken);
        served.refresh();
        assert!(crate::ios_proxy::is_set_up(udid));
        // A Node that stops serving offers nothing.
        drop(served);
        assert!(!crate::ios_proxy::is_set_up(udid));
    }

    #[tokio::test]
    async fn a_phone_set_up_while_the_node_runs_is_served_and_offered() {
        let _flag = crate::ios_proxy::PRIVATE_FLAG_TEST.lock().await;
        let (config, pac_port) = serving(2);
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("node.json");
        let udid = "SERVE-LATE-SETUP";
        let served = serve(
            config.clone(),
            &state,
            "mac.local".into(),
            "ca",
            chrono::Utc::now(),
        )
        .unwrap();
        assert!(!crate::ios_proxy::is_set_up(udid));
        // The setup command, another process, while the Node runs.
        let setup = Registry::reset_on_disk(
            &Registry::path_for(&state),
            config.ports.clone(),
            udid,
            "ca",
        )
        .unwrap();
        let port = setup.port;
        // The phone fetches its PAC: the Node reloads, serves it and binds the phone's port.
        let reply = fetch_pac(pac_port, udid, &setup.token).await;
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
        assert!(
            reply.contains(&format!("PROXY mac.local:{port}; DIRECT")),
            "{reply}"
        );
        assert!(crate::ios_proxy::is_set_up(udid));
        assert!(TcpStream::connect((LOOPBACK, port)).await.is_ok());
        // Set up against another CA, the phone is not offered by this Node.
        Registry::reset_on_disk(
            &Registry::path_for(&state),
            config.ports.clone(),
            udid,
            "other",
        )
        .unwrap();
        served.refresh();
        assert!(!crate::ios_proxy::is_set_up(udid));
    }

    /// Limits short enough for a test.
    fn limited(
        config: Arc<IosProxyConfig>,
        registry: Arc<Mutex<Registry>>,
        timeout: Duration,
        max_connections: usize,
    ) -> Arc<PhoneProxies> {
        PhoneProxies::start_limited(
            config,
            registry,
            OwnGuard::Off,
            IdleLimits {
                timeout,
                max_connections,
            },
        )
    }

    #[tokio::test]
    async fn an_admitted_connection_stamps_the_phones_use_at_most_hourly() {
        let (up, _) = http_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let path = registry.lock().unwrap().path().to_path_buf();
        let _proxies = unguarded(config("127.0.0.0/8"), registry.clone());
        assert_eq!(registry.lock().unwrap().phone(UDID).unwrap().used_at, None);
        let (head, _) = ask(port, &get_head(&format!("http://localhost:{up}/a"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        tokio::time::sleep(Duration::from_millis(200)).await;
        let first = registry.lock().unwrap().phone(UDID).unwrap().used_at;
        assert!(first.is_some(), "the use was not stamped");
        // Saved, so the 30-day prune of a restarted Node sees it.
        assert_eq!(
            Registry::load(&path).unwrap().phone(UDID).unwrap().used_at,
            first
        );
        let (head, _) = ask(port, &get_head(&format!("http://localhost:{up}/b"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(registry.lock().unwrap().phone(UDID).unwrap().used_at, first);
    }

    #[tokio::test]
    async fn an_idle_connection_quiet_for_the_timeout_is_closed() {
        let up = keepalive_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let _proxies = limited(config("127.0.0.0/8"), registry, Duration::from_secs(1), 256);
        let mut kept = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let url = format!("http://localhost:{up}/kept");
        // Busy, it stays open past the timeout.
        for n in 1..=4 {
            kept.write_all(keepalive_get(&url).as_bytes())
                .await
                .unwrap();
            // Each request reaches the upstream on a connection of its own.
            assert!(
                read_answer(&mut kept).await.contains("{\"n\":1}"),
                "request {n}"
            );
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
        // Quiet, it is closed.
        assert_closed(&mut kept, "the quiet keep-alive connection").await;
        // A tunnel the same.
        let (head, mut tunnel) = ask(port, &connect_head(&format!("localhost:{up}"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        tunnel
            .write_all(keepalive_get("/through").as_bytes())
            .await
            .unwrap();
        assert!(read_answer(&mut tunnel).await.contains("{\"n\":1}"));
        assert_closed(&mut tunnel, "the quiet tunnel").await;
    }

    #[tokio::test]
    async fn a_phone_has_at_most_its_cap_of_idle_connections() {
        let up = keepalive_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = limited(config("127.0.0.0/8"), registry, Duration::from_secs(600), 2);
        let url = format!("http://localhost:{up}/kept");
        let mut open = Vec::new();
        for _ in 0..2 {
            let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            s.write_all(keepalive_get(&url).as_bytes()).await.unwrap();
            assert!(read_answer(&mut s).await.contains("{\"n\":1}"));
            open.push(s);
        }
        // The third is told why, then closed.
        let (answer, _) = ask(port, &get_head(&url)).await;
        assert!(answer.starts_with("HTTP/1.1 503"), "{answer}");
        // One closed frees its place.
        drop(open.pop());
        tokio::time::sleep(Duration::from_millis(100)).await;
        let (answer, _) = ask(port, &get_head(&url)).await;
        assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
        // A capture is not limited by it.
        let capture = capture().await;
        let _attached = proxies.attach(UDID, capture.clone()).unwrap();
        let mut held = Vec::new();
        for _ in 0..3 {
            let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            s.write_all(keepalive_get(&url).as_bytes()).await.unwrap();
            assert!(read_answer(&mut s).await.contains("{\"n\":1}"));
            held.push(s);
        }
    }

    #[test]
    fn phones_set_up_with_another_ca_are_named() {
        let dir = tempfile::tempdir().unwrap();
        let mut r = Registry::load(&dir.path().join("r.json")).unwrap();
        r.reset("OLD", "old-ca");
        r.reset("NEW", "ca");
        r.port_for("NEVER-SET-UP").unwrap();
        assert_eq!(stale_ca(&r, "ca"), vec!["OLD".to_string()]);
    }
}
