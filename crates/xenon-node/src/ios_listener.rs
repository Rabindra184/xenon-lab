//! iPhone network capture: the per-phone proxy listeners.
//!
//! Every set-up iPhone's Wi-Fi proxy points, for good, at its own port here (`ios_proxy`). While
//! no session captures the phone its traffic is passed through untouched: nothing decrypted,
//! recorded or logged, not even where it goes, since the phone is someone's between sessions.
//! While a session captures it, each connection accepted from then on is that session's
//! [`Capture`]'s.

use crate::capture::{Capture, Upstream, HOP_BY_HOP};
use crate::ios_proxy::{IosProxyConfig, Registry};
use anyhow::{bail, Context, Result};
use bytes::Bytes;
use http::{header, HeaderValue, Method, Request, Response, StatusCode, Uri};
use http_body_util::{combinators::BoxBody, BodyExt, Empty, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

type Body = BoxBody<Bytes, hyper::Error>;

/// One listener per phone, bound for as long as this lives.
pub struct PhoneProxies {
    config: Arc<IosProxyConfig>,
    registry: Arc<Mutex<Registry>>,
    /// The one guard for both idle and captured connections: the Node's own addresses refused.
    upstream: Upstream,
    phones: Mutex<HashMap<String, Phone>>,
}

struct Phone {
    port: u16,
    state: Arc<PhoneState>,
    task: JoinHandle<()>,
}

struct PhoneState {
    udid: String,
    capture: Mutex<Option<Arc<Capture>>>,
    seen: AtomicU64,
}

/// A session's capture on a phone; the phone's new connections go back to idle when dropped.
pub struct AttachGuard {
    state: Arc<PhoneState>,
    capture: Arc<Capture>,
}

impl Drop for AttachGuard {
    fn drop(&mut self) {
        let mut slot = self.state.capture.lock().unwrap();
        if slot.as_ref().is_some_and(|c| Arc::ptr_eq(c, &self.capture)) {
            *slot = None;
        }
    }
}

impl PhoneProxies {
    /// Bind every phone on record. A port that cannot be bound is logged and skipped, so one
    /// phone's port taken by something else costs only that phone.
    pub fn start(config: Arc<IosProxyConfig>, registry: Arc<Mutex<Registry>>) -> Arc<Self> {
        Self::start_with(config, registry, true)
    }

    /// Without the own-address guard, so tests can reach upstreams on loopback.
    #[cfg(test)]
    fn start_unguarded(config: Arc<IosProxyConfig>, registry: Arc<Mutex<Registry>>) -> Arc<Self> {
        Self::start_with(config, registry, false)
    }

    fn start_with(
        config: Arc<IosProxyConfig>,
        registry: Arc<Mutex<Registry>>,
        refuse_own: bool,
    ) -> Arc<Self> {
        let udids = registry.lock().unwrap().udids();
        let proxies = Arc::new(PhoneProxies {
            upstream: Upstream::direct(config.allow_private, refuse_own),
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
                capture: Mutex::new(None),
                seen: AtomicU64::new(0),
            }),
        };
        let task = tokio::spawn(accept(
            listener,
            state.clone(),
            self.config.clone(),
            self.registry.clone(),
            self.upstream.clone(),
        ));
        phones.insert(udid.to_string(), Phone { port, state, task });
        Ok(port)
    }

    /// Hand the phone's connections accepted from now on to `capture`, until the guard drops.
    /// Connections already open stay where they are.
    pub fn attach(&self, udid: &str, capture: Arc<Capture>) -> Result<AttachGuard> {
        let state = match self.phones.lock().unwrap().get(udid) {
            Some(phone) => phone.state.clone(),
            None => bail!("no proxy port is served for this phone"),
        };
        let mut slot = state.capture.lock().unwrap();
        if slot.is_some() {
            bail!("the phone is already captured by another session");
        }
        *slot = Some(capture.clone());
        drop(slot);
        Ok(AttachGuard { state, capture })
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
        let capture = state.capture.lock().unwrap().clone();
        let upstream = upstream.clone();
        match capture {
            Some(capture) => tokio::spawn(capture.serve_one(stream, upstream)),
            None => tokio::spawn(idle(stream, upstream)),
        };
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
// No `tracing` event here may carry a host, URL or failure reason (which names the host).

async fn idle(phone: TcpStream, upstream: Upstream) {
    let service = service_fn(move |req: Request<Incoming>| {
        let upstream = upstream.clone();
        async move { Ok::<_, Infallible>(idle_request(req, upstream).await) }
    });
    let _ = hyper::server::conn::http1::Builder::new()
        .preserve_header_case(true)
        .serve_connection(TokioIo::new(phone), service)
        .with_upgrades()
        .await;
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

async fn idle_request(req: Request<Incoming>, upstream: Upstream) -> Response<Body> {
    if req.method() == Method::CONNECT {
        return idle_connect(req, upstream).await;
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
    let authority = uri.authority().map(|a| a.as_str().to_string());
    let path = uri
        .path_and_query()
        .map(|p| p.as_str().to_string())
        .unwrap_or_else(|| "/".into());
    let stream = match upstream.dial(&host, port).await {
        Ok((stream, _)) => stream,
        Err(failure) => return refused(failure.kind),
    };
    let Ok((mut sender, conn)) = hyper::client::conn::http1::Builder::new()
        .preserve_header_case(true)
        .handshake::<_, Incoming>(TokioIo::new(stream))
        .await
    else {
        return refused("upstream_http");
    };
    tokio::spawn(async move {
        let _ = conn.with_upgrades().await;
    });
    let (mut parts, body) = req.into_parts();
    for name in HOP_BY_HOP {
        parts.headers.remove(*name);
    }
    let phone_upgrade = if parts.headers.contains_key(header::UPGRADE) {
        parts.extensions.remove::<hyper::upgrade::OnUpgrade>()
    } else {
        None
    };
    parts.uri = path
        .parse::<Uri>()
        .unwrap_or_else(|_| Uri::from_static("/"));
    if !parts.headers.contains_key(header::HOST) {
        if let Some(v) = authority.and_then(|a| HeaderValue::from_str(&a).ok()) {
            parts.headers.insert(header::HOST, v);
        }
    }
    let mut res = match sender.send_request(Request::from_parts(parts, body)).await {
        Ok(res) => res,
        Err(_) => return refused("upstream_http"),
    };
    if res.status() == StatusCode::SWITCHING_PROTOCOLS {
        if let Some(phone_side) = phone_upgrade {
            let upstream_side = hyper::upgrade::on(&mut res);
            tokio::spawn(async move {
                if let (Ok(p), Ok(u)) = (phone_side.await, upstream_side.await) {
                    let _ =
                        tokio::io::copy_bidirectional(&mut TokioIo::new(p), &mut TokioIo::new(u))
                            .await;
                }
            });
        }
        let (parts, _) = res.into_parts();
        return Response::from_parts(parts, empty());
    }
    res.map(BodyExt::boxed)
}

/// Dialled before the phone is answered, so a refused address is a 502 and not a tunnel that
/// closes at once.
async fn idle_connect(req: Request<Incoming>, upstream: Upstream) -> Response<Body> {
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
    tokio::spawn(async move {
        if let Ok(phone) = hyper::upgrade::on(req).await {
            let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(phone), &mut stream).await;
        }
    });
    Response::new(empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::{client_config, Capture, CaptureCa, CaptureConfig};
    use crate::ios_proxy::{IosProxyConfig, Registry};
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

    /// A free port now; the registry's range is that one port, so the listener takes it.
    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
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
        };
        Capture::new("s1", config, ca, client_config(&[]).unwrap()).unwrap()
    }

    #[tokio::test]
    async fn idle_connect_is_passed_through_untouched() {
        let (up, upstream_ca, dials) = tls_echo_upstream().await;
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = PhoneProxies::start_unguarded(config("127.0.0.0/8"), registry);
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
        let _proxies = PhoneProxies::start_unguarded(config("127.0.0.0/8"), registry);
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

    #[tokio::test]
    async fn idle_logs_no_host() {
        let logs = Logs::default();
        let writer = logs.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::TRACE)
            .without_time()
            .with_ansi(false)
            .with_writer(move || writer.clone())
            .finish();
        let _logging = tracing::subscriber::set_default(subscriber);
        // Other tests on other threads may have met these callsites first, with no subscriber,
        // and left them cached as uninteresting.
        tracing::callsite::rebuild_interest_cache();

        let (http_up, _) = http_upstream().await;
        let (tls_up, _, _) = tls_echo_upstream().await;
        let closed = free_port();
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let _proxies = PhoneProxies::start_unguarded(config("127.0.0.0/8"), registry);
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
        let a = PhoneProxies::start_unguarded(config("127.0.0.0/8"), registry_a);
        // No PAC fetched at all: nobody may use the port.
        let (registry_b, port_b, _b) = registry(None);
        let b = PhoneProxies::start_unguarded(config("127.0.0.0/8"), registry_b);
        // The fetcher, but outside the allowed network.
        let (registry_c, port_c, _c) = registry(Some(LOOPBACK));
        let c = PhoneProxies::start_unguarded(config("10.0.0.0/8"), registry_c);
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
        let proxies = PhoneProxies::start_unguarded(config("127.0.0.0/8"), registry);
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

        // Attachable again once detached.
        drop(proxies.attach(UDID, capture).unwrap());
    }

    /// Two consecutive free ports, for a range that holds two phones.
    fn two_free_ports() -> u16 {
        loop {
            let p = free_port();
            if p < u16::MAX && std::net::TcpListener::bind(("127.0.0.1", p + 1)).is_ok() {
                return p;
            }
        }
    }

    #[tokio::test]
    async fn start_binds_known_phones_and_ensure_binds_a_new_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        let first = two_free_ports();
        let mut r = Registry::load(&path).unwrap().with_ports(first..=first + 1);
        r.port_for(UDID).unwrap();
        let registry = Arc::new(Mutex::new(r));
        let proxies = PhoneProxies::start_unguarded(config("127.0.0.0/8"), registry);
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
    async fn dropping_the_proxies_closes_the_ports() {
        let (registry, port, _dir) = registry(Some(LOOPBACK));
        let proxies = PhoneProxies::start_unguarded(config("127.0.0.0/8"), registry);
        drop(proxies);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    }
}
