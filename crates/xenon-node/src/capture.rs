//! Network capture for an Appium session (docs/adr/0034).
//!
//! A proxy on 127.0.0.1 behind the phone's proxy port. Plain HTTP is captured whole. A `CONNECT`
//! is answered `200` and the phone's TLS is terminated with a certificate for that host, signed by
//! this Node's capture CA; the upstream is a fresh TLS connection that verifies the real
//! certificate. A host whose client refuses our certificate is recorded once and passed through
//! untouched for the rest of the session, so other apps keep working. HTTP is served and forwarded
//! with hyper (HTTP/1.1 both sides); bodies stream, and the capture keeps a capped copy.
//!
//! Upstreams leave from this host only to public addresses (the Hub's webhook guard, ported), or
//! through the session's private-network tunnel. Credentials in headers are redacted before
//! anything is recorded.

use crate::net_tunnel::TunnelDialer;
use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use bytes::Bytes;
use chrono::{DateTime, Datelike, Utc};
use http::{header, HeaderMap, HeaderValue, Method, Request, Response, StatusCode, Uri};
use http_body_util::{combinators::BoxBody, BodyExt, Full};
use hyper::body::{Body, Frame, Incoming, SizeHint};
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use rcgen::{
    BasicConstraints, CertificateParams, DistinguishedName, DnType, IsCa, KeyPair, KeyUsagePurpose,
    SanType, SerialNumber,
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::convert::Infallible;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context as TaskContext, Poll};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_rustls::{TlsAcceptor, TlsConnector};
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

/// Listed in `supported_commands`, and a device capability, by a Node that captures.
pub const CAPABILITY: &str = "network.capture";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(20);
/// How long the phone's handshake waits on the question "does this port speak TLS" (`connect`):
/// no answer in time is not taken as "no", and the requests report the slow upstream as before.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// A body larger than this is not buffered for a rewrite; it passes unchanged.
const REWRITE_LIMIT: usize = 16 * 1024 * 1024;
/// The most a `network.capture` answer's value may take. The Hub's `/ws/nodes` socket takes
/// messages of at most 1 MiB (`maxPayload` in packages/hub/src/node-gateway/NodeGateway.ts) and
/// closes the whole control connection (1009) on a larger one, dropping every device of the Node;
/// the rest is room for the `command.result` envelope.
pub const ANSWER_BUDGET: usize = 900 * 1024;
const _: () = assert!(ANSWER_BUDGET < 1024 * 1024, "the Hub's maxPayload is 1 MiB");
const MAX_RULES: usize = 100;
const REDACTED: &str = "[redacted]";
const REDACT: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
];
pub(crate) const HOP_BY_HOP: &[&str] = &[
    "proxy-connection",
    "proxy-authorization",
    "keep-alive",
    "te",
    "trailer",
];

type ProxyBody = BoxBody<Bytes, hyper::Error>;

// ── Configuration ───────────────────────────────────────────────────────────────────────────────

/// What a session asked for, from `automation.start` `capture` (checked by the Hub first).
#[derive(Debug, Clone)]
pub struct CaptureConfig {
    pub capture_bodies: bool,
    pub body_limit: usize,
    pub buffer: usize,
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    pub mocks: Vec<Value>,
    /// Let upstreams reach private addresses: the lab's own servers for a captured iPhone
    /// (ios_proxy), and the test servers on loopback in tests. The machine's own addresses stay
    /// refused where the caller asks (`OwnGuard`).
    pub allow_private: bool,
    /// The Hub reads the CA reason `user_ca`. An older Hub's strict parse of the start's answer
    /// would drop the whole answer on a reason it does not know, so it is told `real_device`.
    pub user_ca: bool,
}

pub fn parse_config(params: &Map<String, Value>) -> Result<Option<CaptureConfig>> {
    let Some(capture) = params.get("capture") else {
        return Ok(None);
    };
    let capture = capture
        .as_object()
        .ok_or_else(|| anyhow!("capture must be an object"))?;
    let strings = |name: &str| -> Result<Vec<String>> {
        match capture.get(name) {
            None | Some(Value::Null) => Ok(Vec::new()),
            Some(Value::Array(items)) => items
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(|s| s.to_ascii_lowercase())
                        .ok_or_else(|| anyhow!("{name} must be strings"))
                })
                .collect(),
            _ => bail!("{name} must be a list"),
        }
    };
    let mocks = match capture.get("mocks") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(rules)) => rules.clone(),
        _ => bail!("mocks must be a list"),
    };
    if mocks.len() > MAX_RULES {
        bail!("at most {MAX_RULES} mocks");
    }
    Ok(Some(CaptureConfig {
        capture_bodies: capture
            .get("capture_bodies")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        body_limit: capture
            .get("body_limit")
            .and_then(Value::as_u64)
            .unwrap_or(256 * 1024)
            .min(4 * 1024 * 1024) as usize,
        buffer: capture
            .get("buffer")
            .and_then(Value::as_u64)
            .unwrap_or(1000)
            .clamp(1, 5000) as usize,
        include: strings("include_hosts")?,
        exclude: strings("exclude_hosts")?,
        mocks,
        allow_private: false,
        user_ca: capture
            .get("user_ca")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    }))
}

/// Google and Android system endpoints: with the CA in an emulator's system trust store
/// (XEN-136) and no `includeHosts`, these are passed through untouched, so the phone's own
/// services and signed-in accounts are never decrypted, only their host names recorded.
pub const SYSTEM_HOSTS: [&str; 9] = [
    "**.googleapis.com",
    "**.google.com",
    "**.gstatic.com",
    "**.android.com",
    "**.googleusercontent.com",
    "**.gvt1.com",
    "**.gvt2.com",
    "**.ggpht.com",
    "**.youtube.com",
];

/// The plugin's host patterns: `*` is one label, `**` any number of labels, a bare `*` any host.
pub fn host_matches(pattern: &str, host: &str) -> bool {
    let pattern = pattern.trim().trim_end_matches('.').to_ascii_lowercase();
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if pattern == "*" {
        return true;
    }
    fn go(p: &[&str], h: &[&str]) -> bool {
        match (p.first(), h.first()) {
            (None, None) => true,
            (Some(&"**"), _) => go(&p[1..], h) || (!h.is_empty() && go(p, &h[1..])),
            (Some(&"*"), Some(_)) => go(&p[1..], &h[1..]),
            (Some(a), Some(b)) => a == b && go(&p[1..], &h[1..]),
            _ => false,
        }
    }
    let p: Vec<&str> = pattern.split('.').collect();
    let h: Vec<&str> = host.split('.').collect();
    go(&p, &h)
}

/// The plugin's URL globs: no `*` means equal; `*` stays within a path segment, `**` crosses them.
pub fn url_matches(pattern: &str, url: &str) -> bool {
    if !pattern.contains('*') {
        return pattern == url;
    }
    fn go(p: &[u8], u: &[u8]) -> bool {
        if p.is_empty() {
            return u.is_empty();
        }
        if p.starts_with(b"**") {
            let rest = &p[2..];
            return (0..=u.len()).any(|i| go(rest, &u[i..]));
        }
        if p[0] == b'*' {
            let rest = &p[1..];
            let mut i = 0;
            loop {
                if go(rest, &u[i..]) {
                    return true;
                }
                if i >= u.len() || u[i] == b'/' {
                    return false;
                }
                i += 1;
            }
        }
        !u.is_empty() && p[0] == u[0] && go(&p[1..], &u[1..])
    }
    go(pattern.as_bytes(), url.as_bytes())
}

// ── Address guard (the Hub's webhooks/v1/outbound.ts, ported) ─────────────────────────────────────

/// `::ffff:a.b.c.d` is `a.b.c.d`, so one rule covers both spellings.
fn unmap(addr: IpAddr) -> IpAddr {
    match addr {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
        v4 => v4,
    }
}

/// Why the Node may not connect to `addr`, or None when it may. `own` is `Some` with this
/// machine's own addresses when a captured phone is the caller: those and all of loopback (127/8
/// and ::1, so any lo0 alias too) are refused even when private ones are allowed, since the phone
/// must not reach the Node's own services or the Mac mini's LAN address through its proxy.
pub fn refused_address(
    addr: IpAddr,
    allow_private: bool,
    own: Option<&[IpAddr]>,
) -> Option<&'static str> {
    let ip = unmap(addr);
    if let Some(own) = own {
        if ip.is_loopback() || own.iter().any(|o| unmap(*o) == ip) {
            return Some("refused_address");
        }
    }
    let always = match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 0
                || (o[0] == 169 && o[1] == 254)
                || o[0] >= 224
                || v4 == Ipv4Addr::new(100, 100, 100, 200)
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            v6.is_unspecified()
                || (s[0] & 0xffc0) == 0xfe80
                || (s[0] & 0xff00) == 0xff00
                || v6 == "fd00:ec2::254".parse::<Ipv6Addr>().unwrap()
        }
    };
    if always {
        return Some("refused_address");
    }
    if allow_private {
        return None;
    }
    let private = match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 127
                || o[0] == 10
                || (o[0] == 172 && (16..=31).contains(&o[1]))
                || (o[0] == 192 && o[1] == 168)
                || (o[0] == 100 && (64..=127).contains(&o[1]))
                || (o[0] == 198 && (18..=19).contains(&o[1]))
        }
        IpAddr::V6(v6) => v6.is_loopback() || (v6.segments()[0] & 0xfe00) == 0xfc00,
    };
    private.then_some("refused_address")
}

// ── The capture CA ───────────────────────────────────────────────────────────────────────────────

/// This Node's capture CA: made once, kept 0600 beside the Node's state; its certificate is what
/// teams add to a debug build. Leaf certificates are minted per host and cached.
pub struct CaptureCa {
    pub cert_pem: String,
    ca_der: CertificateDer<'static>,
    ca_cert: rcgen::Certificate,
    ca_key: KeyPair,
    leaf_key: KeyPair,
    leaves: Mutex<HashMap<String, Arc<rustls::ServerConfig>>>,
}

fn ca_params() -> CertificateParams {
    let mut params = CertificateParams::default();
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "Xenon capture CA");
    dn.push(DnType::OrganizationName, "Xenon");
    params.distinguished_name = dn;
    params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    params.not_before = rcgen::date_time_ymd(2026, 1, 1);
    params.not_after = rcgen::date_time_ymd(2036, 1, 1);
    params.serial_number = Some(SerialNumber::from(vec![0x58, 0x65, 0x6e, 0x6f, 0x6e]));
    params
}

/// The certificate at `<state>.capture-ca.pem` when it is `key`'s; else `fresh`, written there.
fn kept_certificate(
    state_path: &Path,
    key: &KeyPair,
    fresh: &rcgen::Certificate,
) -> Result<(String, CertificateDer<'static>)> {
    use rustls::pki_types::pem::PemObject;
    let path = state_path.with_extension("capture-ca.pem");
    let spki = key.public_key_der();
    if let Ok(pem) = std::fs::read_to_string(&path) {
        if let Ok(der) = CertificateDer::from_pem_slice(pem.as_bytes()) {
            // Ours when it carries this key: a certificate left beside another key is replaced.
            if der.windows(spki.len()).any(|w| w == spki.as_slice()) {
                return Ok((pem, der));
            }
        }
    }
    let pem = fresh.pem();
    let tmp = path.with_extension("pem.tmp");
    std::fs::write(&tmp, &pem).with_context(|| format!("writing {}", tmp.display()))?;
    // Public, like the profile made from it.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644))?;
    }
    std::fs::rename(&tmp, &path).with_context(|| format!("writing {}", path.display()))?;
    Ok((pem, fresh.der().clone()))
}

impl CaptureCa {
    /// Load the CA key from `<state>.capture-ca.key`, or make one, and its certificate from
    /// `<state>.capture-ca.pem`, made from the key once. Kept, not rebuilt each start: an ECDSA
    /// signature differs every time it is made, and an iPhone's profile (`ios_proxy`) must hold
    /// the very certificate the Node sends in its chain.
    pub fn load_or_create(state_path: &Path) -> Result<Arc<Self>> {
        let key_path = state_path.with_extension("capture-ca.key");
        let ca_key = match std::fs::read_to_string(&key_path) {
            Ok(pem) => KeyPair::from_pem(&pem).context("reading the capture CA key")?,
            Err(_) => {
                let key = KeyPair::generate().context("making the capture CA key")?;
                // A fresh state path's directory may not exist yet: the CA is made before the
                // Node enrols and writes its state, and without the directory capture stayed off
                // until the next start.
                if let Some(dir) = key_path.parent() {
                    std::fs::create_dir_all(dir).context("making the state directory")?;
                }
                let tmp = key_path.with_extension("key.tmp");
                // 0600 from the first byte: the private key is never readable by others. A temp
                // file left by a crash keeps its own mode if reused, so it goes first.
                let _ = std::fs::remove_file(&tmp);
                let mut file = std::fs::OpenOptions::new();
                file.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    file.mode(0o600);
                }
                std::io::Write::write_all(&mut file.open(&tmp)?, key.serialize_pem().as_bytes())?;
                std::fs::rename(&tmp, &key_path)?;
                key
            }
        };
        // Signs the leaves: their issuer is the subject and key, which the kept one shares.
        let ca_cert = ca_params().self_signed(&ca_key)?;
        let (cert_pem, ca_der) = kept_certificate(state_path, &ca_key, &ca_cert)?;
        Ok(Arc::new(CaptureCa {
            cert_pem,
            ca_der,
            ca_cert,
            ca_key,
            leaf_key: KeyPair::generate()?,
            leaves: Mutex::new(HashMap::new()),
        }))
    }

    /// The CA certificate's DER, as `cert_pem` carries it.
    pub fn cert_der(&self) -> &[u8] {
        self.ca_der.as_ref()
    }

    /// The CA's public key (SubjectPublicKeyInfo DER): the same on every start, unlike the
    /// certificate, whose signature is made afresh each time.
    pub fn public_key_der(&self) -> Vec<u8> {
        self.ca_key.public_key_der()
    }

    /// A TLS server config for `host`, with a certificate signed by this CA.
    pub fn server_config(&self, host: &str) -> Result<Arc<rustls::ServerConfig>> {
        if let Some(config) = self.leaves.lock().unwrap().get(host) {
            return Ok(config.clone());
        }
        let mut params = CertificateParams::default();
        params.subject_alt_names = vec![match host.parse::<IpAddr>() {
            Ok(ip) => SanType::IpAddress(ip),
            Err(_) => SanType::DnsName(host.try_into().context("host name")?),
        }];
        let mut dn = DistinguishedName::new();
        dn.push(DnType::CommonName, host);
        params.distinguished_name = dn;
        let now = Utc::now();
        let before = now - chrono::Duration::days(1);
        let after = now + chrono::Duration::days(365);
        params.not_before =
            rcgen::date_time_ymd(before.year(), before.month() as u8, before.day() as u8);
        params.not_after =
            rcgen::date_time_ymd(after.year(), after.month() as u8, after.day() as u8);
        params.use_authority_key_identifier_extension = true;
        let leaf = params.signed_by(&self.leaf_key, &self.ca_cert, &self.ca_key)?;
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(self.leaf_key.serialize_der()));
        let mut config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(vec![leaf.der().clone(), self.ca_der.clone()], key)?;
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        let config = Arc::new(config);
        self.leaves
            .lock()
            .unwrap()
            .insert(host.to_string(), config.clone());
        Ok(config)
    }
}

// ── Entries and the HAR ──────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct Failure {
    pub kind: &'static str,
    pub reason: String,
}

/// Where an exchange's time went (DBG-011), in milliseconds, as HAR 1.2 `timings` holds it.
/// `None` is HAR's -1: the phase did not happen here (no DNS through a tunnel, no TLS for plain
/// HTTP, no connection at all for a mock). `connect` includes `ssl`, as HAR says.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Timings {
    pub dns: Option<f64>,
    pub connect: Option<f64>,
    pub ssl: Option<f64>,
    pub send: f64,
    pub wait: f64,
    pub receive: f64,
}

impl Timings {
    /// An exchange answered without an upstream (a mock), or one that failed before an answer:
    /// all of its time as waiting.
    fn waited(ms: f64) -> Self {
        Timings {
            wait: ms,
            ..Timings::default()
        }
    }

    /// HAR `time`: the sum of the phases that happened, `ssl` excepted (it is inside `connect`).
    pub fn total(&self) -> f64 {
        self.dns.unwrap_or(0.0) + self.connect.unwrap_or(0.0) + self.send + self.wait + self.receive
    }

    fn har(&self) -> Value {
        let or_none = |v: Option<f64>| v.map_or(json!(-1), |ms| json!(ms));
        json!({
            "blocked": -1,
            "dns": or_none(self.dns),
            "connect": or_none(self.connect),
            "ssl": or_none(self.ssl),
            "send": self.send,
            "wait": self.wait,
            "receive": self.receive,
        })
    }
}

/// Milliseconds, to the microsecond.
fn ms(d: Duration) -> f64 {
    (d.as_secs_f64() * 1_000_000.0).round() / 1_000.0
}

/// When a request finished sending, for HAR `send`: the end of its body, never after the answer.
/// A body that had not ended when the answer came (an early reply, such as a 413 or a redirect
/// before the upload finished) was still being sent then, so it is `answered`; only a request
/// with no body is sent with its head, at `sending`.
fn send_ended(
    sending: Instant,
    answered: Instant,
    body_ended: Option<Instant>,
    has_body: bool,
) -> Instant {
    let end = match body_ended {
        Some(at) => at.min(answered),
        None if has_body => answered,
        None => sending,
    };
    end.max(sending)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    /// The capture's change sequence when this entry was recorded or last changed: a live reader
    /// asks for everything after the last one it saw (`list_since`).
    #[serde(skip)]
    pub changed: u64,
    /// Not in the plugin's `getRequests` shape; in the HAR.
    #[serde(skip)]
    pub timings: Option<Timings>,
    pub started_at: DateTime<Utc>,
    pub method: String,
    pub url: String,
    pub host: String,
    pub status: Option<u16>,
    pub request_headers: Vec<(String, String)>,
    pub response_headers: Vec<(String, String)>,
    #[serde(skip)]
    pub request_body: Option<Vec<u8>>,
    #[serde(skip)]
    pub response_body: Option<Vec<u8>>,
    pub request_size: u64,
    pub response_size: u64,
    pub duration_ms: u64,
    pub mocked: bool,
    pub mock_id: Option<String>,
    pub modified: bool,
    pub passthrough: bool,
    /// A pass-through connection still carrying bytes: recorded when it opens, so a capture read
    /// before it closes (at a session's end, say) still shows it; sizes and time come at the close.
    pub open: bool,
    pub failure: Option<Failure>,
}

/// Header pairs with credential values redacted.
pub fn redacted(headers: &HeaderMap) -> Vec<(String, String)> {
    headers
        .iter()
        .map(|(name, value)| {
            let name = name.as_str().to_string();
            let value = if REDACT.contains(&name.as_str()) {
                REDACTED.to_string()
            } else {
                String::from_utf8_lossy(value.as_bytes()).into_owned()
            };
            (name, value)
        })
        .collect()
}

fn body_json(body: &Option<Vec<u8>>) -> Value {
    match body {
        None => Value::Null,
        Some(bytes) => match std::str::from_utf8(bytes) {
            Ok(text) => json!(text),
            Err(_) => json!({ "base64": base64::engine::general_purpose::STANDARD.encode(bytes) }),
        },
    }
}

impl Entry {
    /// As the plugin's `getRequests` answers one, bodies optional.
    pub fn view(&self, bodies: bool) -> Value {
        let mut v = serde_json::to_value(self).unwrap_or(Value::Null);
        if bodies {
            v["requestBody"] = body_json(&self.request_body);
            v["responseBody"] = body_json(&self.response_body);
        }
        v
    }

    fn har(&self) -> Value {
        self.har_with(true)
    }

    /// The HAR entry with the capture's `_id` and `_open`; without bodies for a live list.
    fn har_with(&self, bodies: bool) -> Value {
        let headers = |h: &[(String, String)]| -> Vec<Value> {
            h.iter()
                .map(|(n, v)| json!({ "name": n, "value": v }))
                .collect()
        };
        let mime = |h: &[(String, String)]| {
            h.iter()
                .find(|(n, _)| n == "content-type")
                .map(|(_, v)| v.clone())
                .unwrap_or_default()
        };
        let query: Vec<Value> = self
            .url
            .split_once('?')
            .map(|(_, q)| {
                q.split('&')
                    .filter(|p| !p.is_empty())
                    .map(|p| {
                        let (n, v) = p.split_once('=').unwrap_or((p, ""));
                        json!({ "name": n, "value": v })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let response_body = if bodies { &self.response_body } else { &None };
        let content = match response_body {
            Some(bytes) => match std::str::from_utf8(bytes) {
                Ok(text) => {
                    json!({ "size": self.response_size, "mimeType": mime(&self.response_headers), "text": text })
                }
                Err(_) => json!({
                    "size": self.response_size,
                    "mimeType": mime(&self.response_headers),
                    "text": base64::engine::general_purpose::STANDARD.encode(bytes),
                    "encoding": "base64",
                }),
            },
            None => json!({ "size": self.response_size, "mimeType": mime(&self.response_headers) }),
        };
        let mut request = json!({
            "method": self.method,
            "url": self.url,
            "httpVersion": "HTTP/1.1",
            "headers": headers(&self.request_headers),
            "queryString": query,
            "cookies": [],
            "headersSize": -1,
            "bodySize": self.request_size,
        });
        if let Some(body) = self.request_body.as_ref().filter(|_| bodies) {
            request["postData"] = json!({
                "mimeType": mime(&self.request_headers),
                "text": String::from_utf8_lossy(body),
            });
        }
        // Why an exchange has no decrypted content, in words a HAR viewer shows.
        let comment = match (&self.failure, self.open) {
            (Some(f), _) => f.reason.clone(),
            (None, true) if self.passthrough => {
                "passed through without decryption; still open when the capture was read".into()
            }
            (None, false) if self.passthrough => "passed through without decryption".into(),
            _ => String::new(),
        };
        json!({
            "startedDateTime": self.started_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "time": self.timings.as_ref().map_or(self.duration_ms as f64, Timings::total),
            "comment": comment,
            "request": request,
            "response": {
                "status": self.status.unwrap_or(0),
                "statusText": "",
                "httpVersion": "HTTP/1.1",
                "headers": headers(&self.response_headers),
                "cookies": [],
                "content": content,
                "redirectURL": "",
                "headersSize": -1,
                "bodySize": self.response_size,
            },
            "cache": {},
            // An exchange that failed before an answer has no phases: its time as waiting.
            "timings": self
                .timings
                .clone()
                .unwrap_or_else(|| Timings::waited(self.duration_ms as f64))
                .har(),
            "_id": self.id,
            "_open": self.open,
            "_mocked": self.mocked,
            "_modified": self.modified,
            "_mockId": self.mock_id,
            "_passthrough": self.passthrough,
            "_failure": self.failure.as_ref().map(|f| f.kind),
        })
    }
}

/// A failure the HAR keeps: a host whose client refused the capture certificate is passed through
/// from then on, and one whose server answered no TLS had the phone's handshake refused (it retries
/// over `http://`); a HAR without either would hide that the phone talked to it at all.
fn kept_in_har(e: &Entry) -> bool {
    e.failure
        .as_ref()
        .is_none_or(|f| f.kind == "not_decrypted" || f.kind == "not_tls")
}

/// HAR 1.2 of `entries`. Failed exchanges are left out as the plugin does, except a host that
/// refused the capture certificate or a port that answered no TLS, kept as a CONNECT with status 0
/// and the reason as `comment`.
pub fn har_of(entries: &[Entry], session: &str) -> Value {
    json!({
        "log": {
            "version": "1.2",
            "creator": { "name": "Xenon", "version": crate::VERSION, "comment": format!("session={session}") },
            "entries": entries.iter().filter(|e| kept_in_har(e)).map(Entry::har).collect::<Vec<_>>(),
        }
    })
}

// ── Rules ────────────────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
struct Rule {
    id: String,
    url: String,
    method: Option<String>,
    raw: Value,
}

fn rule_of(raw: &Value, n: u64) -> Result<Rule> {
    let obj = raw
        .as_object()
        .ok_or_else(|| anyhow!("a mock must be an object"))?;
    let m = obj
        .get("match")
        .and_then(Value::as_object)
        .ok_or_else(|| anyhow!("a mock needs match"))?;
    let url = m
        .get("url")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("match.url must be text"))?
        .to_string();
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(String::from)
        .unwrap_or_else(|| format!("mock-{}-{n}", Utc::now().timestamp_millis()));
    let mut raw = raw.clone();
    raw["id"] = json!(id);
    raw["addedAt"] = json!(Utc::now().to_rfc3339());
    Ok(Rule {
        id,
        url,
        method: m
            .get("method")
            .and_then(Value::as_str)
            .map(str::to_ascii_uppercase),
        raw,
    })
}

fn body_bytes(v: &Value) -> Vec<u8> {
    match v {
        Value::String(s) => s.clone().into_bytes(),
        Value::Null => Vec::new(),
        other => other.to_string().into_bytes(),
    }
}

/// The shallow `jsonMerge` of the plugin: the patch's fields over the original object.
fn json_merge(original: &[u8], patch: &Value) -> Vec<u8> {
    match (serde_json::from_slice::<Value>(original), patch) {
        (Ok(Value::Object(mut base)), Value::Object(p)) => {
            for (k, v) in p {
                base.insert(k.clone(), v.clone());
            }
            Value::Object(base).to_string().into_bytes()
        }
        _ => body_bytes(patch),
    }
}

// ── Upstream ─────────────────────────────────────────────────────────────────────────────────────

pub(crate) trait Io: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Io for T {}

/// Where a captured connection's requests go: straight out from this machine, or through a
/// private-network tunnel.
#[derive(Clone)]
pub enum Upstream {
    Direct {
        allow_private: bool,
        own: OwnGuard,
    },
    Tunnel(TunnelDialer),
    /// The tunnel's hosts through it, every other host by `direct`: an iPhone's phone-wide proxy
    /// carries all its traffic, but only the tunnel's hosts are private.
    Split {
        tunnel: TunnelDialer,
        direct: Box<Upstream>,
    },
}

/// Whether a direct upstream refuses this machine's own addresses (and loopback).
#[derive(Clone, Debug)]
pub enum OwnGuard {
    /// The Android path: its proxy sits behind the phone's adb reverse, not on a LAN.
    Off,
    /// iPhone capture: `own_addresses()` read per connection, refused when unreadable.
    Live,
    /// A fixed list, so tests can run the guard against addresses of their choosing.
    #[cfg(test)]
    Fixed(Vec<IpAddr>),
}

impl Upstream {
    pub fn direct(allow_private: bool, own: OwnGuard) -> Self {
        Upstream::Direct { allow_private, own }
    }

    pub fn split(tunnel: TunnelDialer, direct: Upstream) -> Self {
        Upstream::Split {
            tunnel,
            direct: Box::new(direct),
        }
    }

    /// A byte stream to `host:port` with the time its name lookup took (none through a tunnel,
    /// whose far end looks it up), or why not. Direct: the address connected to is the one
    /// checked, never a second lookup.
    pub(crate) async fn dial(
        &self,
        host: &str,
        port: u16,
    ) -> std::result::Result<(Box<dyn Io>, Option<f64>), Failure> {
        match self {
            // Decided by the tunnel's own rule and never by whether the dial worked: an allowed
            // host that fell back to a direct dial would reach a public host of that name (or leak
            // the name to this machine's resolver) instead of the private one the tester meant.
            Upstream::Split { tunnel, direct } => {
                if tunnel.allows(host, port) {
                    dial_tunnel(tunnel, host, port).await
                } else {
                    Box::pin(direct.dial(host, port)).await
                }
            }
            Upstream::Tunnel(dialer) => dial_tunnel(dialer, host, port).await,
            Upstream::Direct { allow_private, own } => {
                let looking = Instant::now();
                let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
                    .await
                    .map_err(|e| Failure {
                        kind: "dns",
                        reason: e.to_string(),
                    })?
                    .collect();
                let dns = ms(looking.elapsed());
                // Fail closed: with the machine's addresses unreadable nothing can be said to be
                // somebody else's.
                let own = match own {
                    OwnGuard::Off => None,
                    OwnGuard::Live => {
                        Some(crate::ios_proxy::own_addresses().map_err(|e| Failure {
                            kind: "refused_address",
                            reason: format!("the Node cannot read its own addresses: {e}"),
                        })?)
                    }
                    #[cfg(test)]
                    OwnGuard::Fixed(list) => Some(list.clone()),
                };
                let allowed: Vec<SocketAddr> = addrs
                    .iter()
                    .copied()
                    .filter(|a| refused_address(a.ip(), *allow_private, own.as_deref()).is_none())
                    .collect();
                if allowed.is_empty() {
                    return Err(Failure {
                        kind: "refused_address",
                        reason: format!(
                            "{host} is not a public address; the Node does not connect to it"
                        ),
                    });
                }
                let mut last = String::new();
                for addr in allowed {
                    match timeout(CONNECT_TIMEOUT, TcpStream::connect(addr)).await {
                        Ok(Ok(s)) => return Ok((Box::new(s), Some(dns))),
                        Ok(Err(e)) => last = e.to_string(),
                        Err(_) => last = "timed out".into(),
                    }
                }
                Err(Failure {
                    kind: "connect_failed",
                    reason: last,
                })
            }
        }
    }
}

async fn dial_tunnel(
    dialer: &TunnelDialer,
    host: &str,
    port: u16,
) -> std::result::Result<(Box<dyn Io>, Option<f64>), Failure> {
    dialer
        .dial(host, port)
        .await
        .map(|s| (Box::new(s) as Box<dyn Io>, None))
        .map_err(|reason| Failure {
            kind: "tunnel",
            reason,
        })
}

/// Run `fut` until it ends or `closed` is cancelled, whichever comes first.
pub(crate) fn spawn_until<F>(closed: &CancellationToken, fut: F)
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let closed = closed.clone();
    tokio::spawn(async move {
        tokio::select! {
            _ = closed.cancelled() => {}
            _ = fut => {}
        }
    });
}

/// An answered exchange, and how long its phases took (`send_upstream`).
pub(crate) struct Exchange {
    pub res: Response<Incoming>,
    pub dns: Option<f64>,
    pub tcp: f64,
    pub ssl: Option<f64>,
    pub sending: Instant,
    pub answered: Instant,
}

/// Why an exchange was not answered: `reason` for the record (it names the host, so never for a
/// log line), `status` and `text` for the phone.
pub(crate) struct Refusal {
    pub kind: &'static str,
    pub reason: String,
    pub status: StatusCode,
    pub text: String,
}

impl Refusal {
    fn new(kind: &'static str, reason: String, status: StatusCode, text: &str) -> Self {
        Refusal {
            kind,
            reason,
            status,
            text: text.to_string(),
        }
    }
}

/// One proxied request to `host:port` on a fresh connection (TLS verified against the real
/// certificate when `tls` is given), in origin form with hop-by-hop headers dropped; a 101 is
/// joined to the phone's side. Records and logs nothing: the capture records around it, an idle
/// iPhone (`ios_listener`) must leave no trace. Tasks it leaves running end with `closed`.
pub(crate) async fn send_upstream(
    upstream: &Upstream,
    tls: Option<Arc<rustls::ClientConfig>>,
    host: &str,
    port: u16,
    path: &str,
    mut req: Request<ProxyBody>,
    closed: &CancellationToken,
) -> std::result::Result<Exchange, Refusal> {
    let https = tls.is_some();
    let dialing = Instant::now();
    let (stream, dns) = upstream.dial(host, port).await.map_err(|f| {
        let text = f.reason.clone();
        Refusal::new(f.kind, f.reason, StatusCode::BAD_GATEWAY, &text)
    })?;
    let tcp = (ms(dialing.elapsed()) - dns.unwrap_or(0.0)).max(0.0);
    let handshaking = Instant::now();
    let stream: Box<dyn Io> = match tls {
        Some(config) => {
            let Ok(name) = ServerName::try_from(host.to_string()) else {
                return Err(Refusal::new(
                    "bad_host",
                    host.to_string(),
                    StatusCode::BAD_GATEWAY,
                    "not a host name",
                ));
            };
            match timeout(
                HANDSHAKE_TIMEOUT,
                TlsConnector::from(config).connect(name, stream),
            )
            .await
            {
                Ok(Ok(tls)) => Box::new(tls),
                Ok(Err(e)) => {
                    let reason = format!("the upstream certificate did not verify: {e}");
                    return Err(Refusal::new(
                        "upstream_tls",
                        reason.clone(),
                        StatusCode::BAD_GATEWAY,
                        &reason,
                    ));
                }
                Err(_) => {
                    return Err(Refusal::new(
                        "upstream_tls",
                        "TLS handshake timed out".into(),
                        StatusCode::GATEWAY_TIMEOUT,
                        "upstream TLS timed out",
                    ))
                }
            }
        }
        None => stream,
    };
    let ssl = https.then(|| ms(handshaking.elapsed()));
    let (mut sender, conn) = hyper::client::conn::http1::Builder::new()
        .preserve_header_case(true)
        .handshake::<_, ProxyBody>(TokioIo::new(stream))
        .await
        .map_err(|e| {
            Refusal::new(
                "upstream_http",
                e.to_string(),
                StatusCode::BAD_GATEWAY,
                "upstream refused HTTP",
            )
        })?;
    spawn_until(closed, async move {
        let _ = conn.with_upgrades().await;
    });
    for name in HOP_BY_HOP {
        req.headers_mut().remove(*name);
    }
    // A WebSocket (or other) upgrade: the phone's side, to join to the upstream's on a 101.
    let phone_upgrade = if req.headers().contains_key(header::UPGRADE) {
        req.extensions_mut().remove::<hyper::upgrade::OnUpgrade>()
    } else {
        None
    };
    *req.uri_mut() = path
        .parse::<Uri>()
        .unwrap_or_else(|_| Uri::from_static("/"));
    if !req.headers().contains_key(header::HOST) {
        let default_port = if https { 443 } else { 80 };
        let value = if port == default_port {
            host.to_string()
        } else {
            format!("{host}:{port}")
        };
        if let Ok(v) = HeaderValue::from_str(&value) {
            req.headers_mut().insert(header::HOST, v);
        }
    }
    let sending = Instant::now();
    let mut res = sender.send_request(req).await.map_err(|e| {
        Refusal::new(
            "upstream_http",
            e.to_string(),
            StatusCode::BAD_GATEWAY,
            "the upstream did not answer",
        )
    })?;
    let answered = Instant::now();
    if res.status() == StatusCode::SWITCHING_PROTOCOLS {
        if let Some(phone_side) = phone_upgrade {
            let upstream_side = hyper::upgrade::on(&mut res);
            spawn_until(closed, async move {
                if let (Ok(p), Ok(u)) = (phone_side.await, upstream_side.await) {
                    let _ =
                        tokio::io::copy_bidirectional(&mut TokioIo::new(p), &mut TokioIo::new(u))
                            .await;
                }
            });
        }
    }
    Ok(Exchange {
        res,
        dns,
        tcp,
        ssl,
        sending,
        answered,
    })
}

// ── The session's capture ────────────────────────────────────────────────────────────────────────

pub struct Capture {
    session_id: String,
    config: CaptureConfig,
    ca: Arc<CaptureCa>,
    tls_client: Arc<rustls::ClientConfig>,
    rules: Mutex<Vec<Rule>>,
    log: Mutex<Log>,
    passthrough: Mutex<HashSet<String>>,
    /// `host:port`s that answered the probe with TLS, so later connections are not probed again.
    speaks_tls: Mutex<HashSet<String>>,
    counter: AtomicU64,
    /// The CA is in the device's system trust store (XEN-136): every app that trusts the store is
    /// decrypted, so [`SYSTEM_HOSTS`] are passed through unless the session named its hosts.
    system_trust: AtomicBool,
    /// Cancelled by `close`: every connection, tunnel and upgrade this capture serves ends.
    closed: CancellationToken,
    /// What the HAR says about itself: `NO_TRAFFIC`, `OPENED_BEFORE` (iPhones only).
    no_traffic: AtomicBool,
    opened_before: AtomicBool,
}

/// An iPhone session's HAR when its phone never reached the proxy: an empty HAR alone would read
/// as an app that made no requests.
pub const NO_TRAFFIC: &str = "No connection from the phone reached the Node's proxy during this session. Check that the phone is on Wi-Fi (not cellular) and that its Wi-Fi proxy is set to Automatic with its Xenon PAC URL. If the phone changed address since it fetched its PAC file, turn its Wi-Fi off and on so it fetches it again.";

/// An iPhone's proxy hands a session only the connections opened after it attached; one in flight
/// at that instant stays outside it.
pub const OPENED_BEFORE: &str =
    "Connections the phone opened before the capture began are not included.";

/// How many evicted entries' sequences are remembered, to tell a live reader what it missed.
const EVICTED_KEPT: usize = 5000;

/// The recorded entries and the change sequence, under one lock: an entry's `changed` and the
/// sequence a reader is answered with can never pass each other.
#[derive(Default)]
struct Log {
    entries: VecDeque<Entry>,
    /// The newest `changed` handed out.
    seq: u64,
    /// The `changed` of entries pushed out of the buffer, newest last, at most `EVICTED_KEPT`.
    evicted: VecDeque<u64>,
}

impl Log {
    fn next(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }
}

/// A live read (`list_since`): the entries changed after `since`, oldest change first.
#[derive(Debug)]
pub struct LivePage {
    /// The cursor for the next read: the last entry returned, or the capture's newest change.
    pub seq: u64,
    /// Entries changed after `since` that are gone: pushed out of the buffer (as far as the
    /// capture remembers) or, alone, larger than an answer may be.
    pub dropped: u64,
    /// More changes wait after `seq`.
    pub more: bool,
    pub entries: Vec<Value>,
}

/// The OS roots, for verifying real upstream certificates; `extra` too (tests).
pub fn client_config(extra: &[CertificateDer<'static>]) -> Result<Arc<rustls::ClientConfig>> {
    let mut roots = rustls::RootCertStore::empty();
    for cert in rustls_native_certs::load_native_certs().certs {
        let _ = roots.add(cert);
    }
    for cert in extra {
        roots.add(cert.clone())?;
    }
    let mut config = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()?
    .with_root_certificates(roots)
    .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

fn full(bytes: impl Into<Bytes>) -> ProxyBody {
    Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed()
}

fn plain(status: StatusCode, text: &str) -> Response<ProxyBody> {
    let mut res = Response::new(full(format!("{text}\n")));
    *res.status_mut() = status;
    res.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
    res.headers_mut()
        .insert("x-xenon-capture", HeaderValue::from_static("refused"));
    res
}

impl Capture {
    pub fn new(
        session_id: &str,
        config: CaptureConfig,
        ca: Arc<CaptureCa>,
        tls_client: Arc<rustls::ClientConfig>,
    ) -> Result<Arc<Self>> {
        let capture = Capture {
            session_id: session_id.to_string(),
            config: config.clone(),
            ca,
            tls_client,
            rules: Mutex::new(Vec::new()),
            log: Mutex::new(Log::default()),
            passthrough: Mutex::new(HashSet::new()),
            speaks_tls: Mutex::new(HashSet::new()),
            counter: AtomicU64::new(0),
            system_trust: AtomicBool::new(false),
            closed: CancellationToken::new(),
            no_traffic: AtomicBool::new(false),
            opened_before: AtomicBool::new(false),
        };
        for raw in &config.mocks {
            capture.add_rule(raw)?;
        }
        Ok(Arc::new(capture))
    }

    pub fn add_rule(&self, raw: &Value) -> Result<String> {
        let mut rules = self.rules.lock().unwrap();
        if rules.len() >= MAX_RULES {
            bail!("at most {MAX_RULES} mocks");
        }
        let rule = rule_of(raw, self.counter.fetch_add(1, Ordering::SeqCst))?;
        let id = rule.id.clone();
        rules.retain(|r| r.id != id);
        rules.push(rule);
        Ok(id)
    }

    pub fn remove_rule(&self, id: &str) -> bool {
        let mut rules = self.rules.lock().unwrap();
        let before = rules.len();
        rules.retain(|r| r.id != id);
        rules.len() != before
    }

    pub fn clear_rules(&self) {
        self.rules.lock().unwrap().clear();
    }

    pub fn rules(&self) -> Vec<Value> {
        self.rules
            .lock()
            .unwrap()
            .iter()
            .map(|r| r.raw.clone())
            .collect()
    }

    pub fn entries(&self) -> Vec<Entry> {
        self.log.lock().unwrap().entries.iter().cloned().collect()
    }

    /// The entries recorded or changed after `since` (DBG-009), as HAR entries without bodies,
    /// oldest change first: at most `limit`, within `budget` bytes. A pass-through tunnel is
    /// recorded open and changed at its close, so a reader sees both.
    pub fn list_since(&self, since: u64, limit: usize, budget: usize) -> LivePage {
        // Under the lock: the page's candidates as values without bodies (nothing cloned whole,
        // nothing serialized), the sequence and the evictions, one moment of the capture.
        let (candidates, beyond, head, evicted_after) = {
            let log = self.log.lock().unwrap();
            let mut changed: Vec<&Entry> =
                log.entries.iter().filter(|e| e.changed > since).collect();
            changed.sort_by_key(|e| e.changed);
            let beyond = changed.len() > limit;
            let candidates: Vec<(u64, Value)> = changed
                .into_iter()
                .take(limit)
                .map(|e| (e.changed, e.har_with(false)))
                .collect();
            let evicted_after: Vec<u64> =
                log.evicted.iter().copied().filter(|&c| c > since).collect();
            (candidates, beyond, log.seq, evicted_after)
        };
        // After it: each candidate serialized once, to measure it.
        let mut too_large = 0;
        let mut entries = Vec::new();
        let mut used: usize = 0;
        let mut last = since;
        let mut more = false;
        for (changed, value) in candidates {
            let size = serde_json::to_vec(&value).map_or(usize::MAX, |b| b.len()) + 1;
            if used.saturating_add(size) > budget {
                if entries.is_empty() {
                    // Alone too large to send (headers of megabytes): skipped, said so.
                    too_large += 1;
                    last = changed;
                    continue;
                }
                more = true;
                break;
            }
            used += size;
            last = changed;
            entries.push(value);
        }
        more = more || beyond;
        let seq = if more { last } else { head.max(last) };
        // Only evictions this page's cursor passes, so pages summed never count one twice.
        let evicted = evicted_after.iter().filter(|&&c| c <= seq).count() as u64;
        LivePage {
            seq,
            dropped: evicted + too_large,
            more,
            entries,
        }
    }

    /// One recorded entry by id, as a HAR entry with its bodies; without them (and
    /// `_bodiesOmitted`) when they would not fit in `budget`. None when it is not (or no longer)
    /// in the buffer.
    pub fn entry(&self, id: &str, budget: usize) -> Option<Value> {
        let entry = {
            let log = self.log.lock().unwrap();
            log.entries.iter().rev().find(|e| e.id == id).cloned()
        }?;
        let whole = entry.har_with(true);
        if whole.to_string().len() <= budget {
            return Some(whole);
        }
        let mut bare = entry.har_with(false);
        bare["_bodiesOmitted"] = json!(true);
        Some(bare)
    }

    pub fn har(&self) -> Value {
        let mut entries = self.entries();
        // `close` cuts a pass-through tunnel before its own close is recorded: after it, no
        // tunnel is still open, whatever its entry says. Sizes it never counted stay 0.
        if self.is_closed() {
            let now = Utc::now();
            for e in entries.iter_mut().filter(|e| e.open) {
                e.open = false;
                e.duration_ms = (now - e.started_at).num_milliseconds().max(0) as u64;
            }
        }
        let mut har = har_of(&entries, &self.session_id);
        let comments: Vec<&str> = [
            (self.no_traffic.load(Ordering::SeqCst), NO_TRAFFIC),
            (self.opened_before.load(Ordering::SeqCst), OPENED_BEFORE),
        ]
        .into_iter()
        .filter_map(|(on, text)| on.then_some(text))
        .collect();
        if !comments.is_empty() {
            har["log"]["comment"] = json!(comments.join(" "));
        }
        har
    }

    /// Say in the HAR that nothing reached the proxy during the session.
    pub fn warn_no_traffic(&self) {
        self.no_traffic.store(true, Ordering::SeqCst);
    }

    /// Say in the HAR that connections the phone already had are not in it (iPhones).
    pub fn note_opened_before(&self) {
        self.opened_before.store(true, Ordering::SeqCst);
    }

    /// The newest rule matching, the plugin's LIFO.
    fn rule_for(&self, method: &Method, url: &str) -> Option<Rule> {
        self.rules
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|r| {
                r.method.as_deref().is_none_or(|m| m == method.as_str()) && url_matches(&r.url, url)
            })
            .cloned()
    }

    /// Whether a mock may answer requests to `host:port` without the upstream: one whose URL
    /// matches the host's root, or names the host. Such a host is never probed (`connect`), so
    /// a mocked server is not contacted and a mock still answers when the server is down.
    fn mocks_host(&self, host: &str, port: u16) -> bool {
        let host = host.to_ascii_lowercase();
        let root = format!("https://{host}:{port}/");
        let bare = format!("https://{host}/");
        self.rules.lock().unwrap().iter().any(|r| {
            r.raw.get("respondWith").is_some() && {
                let url = r.url.to_ascii_lowercase();
                url.contains(&host) || url_matches(&url, &root) || url_matches(&url, &bare)
            }
        })
    }

    fn recorded(&self, host: &str) -> bool {
        let host = host.to_ascii_lowercase();
        (self.config.include.is_empty()
            || self.config.include.iter().any(|p| host_matches(p, &host)))
            && !self.config.exclude.iter().any(|p| host_matches(p, &host))
    }

    /// End every connection this capture serves, now and later: a phone's keep-alive connections
    /// and tunnels would otherwise go on being decrypted and recorded after its session.
    pub fn close(&self) {
        self.closed.cancel();
    }

    pub fn is_closed(&self) -> bool {
        self.closed.is_cancelled()
    }

    /// Say the CA went into the device's system trust store for this session (XEN-136).
    pub fn set_system_trust(&self, on: bool) {
        self.system_trust.store(on, Ordering::SeqCst);
    }

    /// A system endpoint left undecrypted because the whole phone trusts the CA.
    fn system_host_kept(&self, host: &str) -> bool {
        self.system_trust.load(Ordering::SeqCst)
            && self.config.include.is_empty()
            && SYSTEM_HOSTS.iter().any(|p| host_matches(p, host))
    }

    fn passes_through(&self, host: &str) -> bool {
        !self.recorded(host)
            || self.system_host_kept(host)
            || self
                .passthrough
                .lock()
                .unwrap()
                .contains(&host.to_ascii_lowercase())
    }

    fn push(&self, mut entry: Entry) {
        if !self.recorded(&entry.host) {
            return;
        }
        let mut log = self.log.lock().unwrap();
        while log.entries.len() >= self.config.buffer {
            if let Some(gone) = log.entries.pop_front() {
                if log.evicted.len() >= EVICTED_KEPT {
                    log.evicted.pop_front();
                }
                // A tunnel still open will never send its close: its eviction is a change of its
                // own, so a reader that saw it open is told it is gone rather than left with it.
                let changed = if gone.open { log.next() } else { gone.changed };
                log.evicted.push_back(changed);
            }
        }
        entry.changed = log.next();
        log.entries.push_back(entry);
    }

    /// Changes a recorded entry in place; nothing when it has been dropped from the buffer.
    fn update(&self, id: &str, change: impl FnOnce(&mut Entry)) {
        let mut log = self.log.lock().unwrap();
        let seq = log.seq + 1;
        if let Some(e) = log.entries.iter_mut().rev().find(|e| e.id == id) {
            change(e);
            e.changed = seq;
            log.seq = seq;
        }
    }

    fn new_entry(&self, method: &str, url: &str, host: &str) -> Entry {
        Entry {
            id: format!(
                "{}-{}",
                self.session_id,
                self.counter.fetch_add(1, Ordering::SeqCst)
            ),
            changed: 0,
            timings: None,
            started_at: Utc::now(),
            method: method.to_string(),
            url: url.to_string(),
            host: host.to_ascii_lowercase(),
            status: None,
            request_headers: Vec::new(),
            response_headers: Vec::new(),
            request_body: None,
            response_body: None,
            request_size: 0,
            response_size: 0,
            duration_ms: 0,
            mocked: false,
            mock_id: None,
            modified: false,
            passthrough: false,
            open: false,
            failure: None,
        }
    }

    fn fail(&self, mut entry: Entry, started: Instant, kind: &'static str, reason: String) {
        entry.duration_ms = started.elapsed().as_millis() as u64;
        entry.failure = Some(Failure { kind, reason });
        self.push(entry);
    }

    /// Serve the phone's proxy connections on `listener` until the task is aborted.
    pub fn serve(
        self: Arc<Self>,
        listener: TcpListener,
        tunnel: Option<TunnelDialer>,
    ) -> tokio::task::JoinHandle<()> {
        let upstream = match tunnel {
            Some(dialer) => Upstream::Tunnel(dialer),
            None => Upstream::direct(self.config.allow_private, OwnGuard::Off),
        };
        tokio::spawn(async move {
            while let Ok((phone, _)) = listener.accept().await {
                tokio::spawn(self.clone().serve_one(phone, upstream.clone()));
            }
        })
    }

    /// One connection from the phone's proxy setting, served until it closes. For a listener
    /// the capture does not own (an iPhone's port, `ios_listener`).
    pub async fn serve_one(self: Arc<Self>, phone: TcpStream, upstream: Upstream) {
        self.serve_connection(phone, upstream, None).await;
    }

    /// One HTTP/1.1 connection from the phone: plain (`authority` None) or decrypted.
    async fn serve_connection<S>(
        self: Arc<Self>,
        io: S,
        upstream: Upstream,
        authority: Option<(String, u16)>,
    ) where
        S: AsyncRead + AsyncWrite + Send + Unpin + 'static,
    {
        let me = self.clone();
        let service = service_fn(move |req: Request<Incoming>| {
            let me = me.clone();
            let upstream = upstream.clone();
            let authority = authority.clone();
            async move { Ok::<_, Infallible>(me.handle(req, upstream, authority).await) }
        });
        let connection = hyper::server::conn::http1::Builder::new()
            .preserve_header_case(true)
            .serve_connection(TokioIo::new(io), service)
            .with_upgrades();
        tokio::select! {
            _ = self.closed.cancelled() => {}
            ended = connection => {
                if let Err(e) = ended {
                    debug!(error = %e, "capture connection ended");
                }
            }
        }
    }

    async fn handle(
        self: Arc<Self>,
        req: Request<Incoming>,
        upstream: Upstream,
        authority: Option<(String, u16)>,
    ) -> Response<ProxyBody> {
        if req.method() == Method::CONNECT {
            return self.connect(req, upstream);
        }
        // Where the request goes: the absolute URI of a plain proxy request, or the decrypted
        // connection's host.
        let (scheme, host, port) = match &authority {
            Some((host, port)) => ("https", host.clone(), *port),
            None => {
                let uri = req.uri();
                let Some(host) = uri.host() else {
                    return plain(
                        StatusCode::BAD_REQUEST,
                        "a proxy request needs an absolute URL",
                    );
                };
                if uri.scheme_str() != Some("http") {
                    return plain(
                        StatusCode::BAD_REQUEST,
                        "only http:// is proxied without CONNECT",
                    );
                }
                ("http", host.to_string(), uri.port_u16().unwrap_or(80))
            }
        };
        let path = req
            .uri()
            .path_and_query()
            .map(|p| p.as_str().to_string())
            .unwrap_or_else(|| "/".into());
        let default_port = if scheme == "https" { 443 } else { 80 };
        let host_port = if port == default_port {
            host.clone()
        } else {
            format!("{host}:{port}")
        };
        let url = format!("{scheme}://{host_port}{path}");
        self.forward(req, upstream, scheme, host, port, path, url)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn forward(
        self: Arc<Self>,
        req: Request<Incoming>,
        upstream: Upstream,
        scheme: &'static str,
        host: String,
        port: u16,
        path: String,
        url: String,
    ) -> Response<ProxyBody> {
        let started = Instant::now();
        let mut entry = self.new_entry(req.method().as_str(), &url, &host);
        let rule = self.rule_for(req.method(), &url);
        let (mut parts, body) = req.into_parts();
        for name in HOP_BY_HOP {
            parts.headers.remove(*name);
        }
        let limit = if self.config.capture_bodies {
            self.config.body_limit
        } else {
            0
        };

        // A mock answers without the upstream.
        if let Some(rule) = rule.as_ref().filter(|r| r.raw.get("respondWith").is_some()) {
            entry.request_headers = redacted(&parts.headers);
            let request = collect_capped(body, REWRITE_LIMIT).await;
            entry.request_size = request.len() as u64;
            if limit > 0 && !request.is_empty() {
                entry.request_body = Some(request[..request.len().min(limit)].to_vec());
            }
            let respond = &rule.raw["respondWith"];
            if let Some(ms) = respond.get("delayMs").and_then(Value::as_u64) {
                tokio::time::sleep(Duration::from_millis(ms.min(60_000))).await;
            }
            let status = respond
                .get("status")
                .and_then(Value::as_u64)
                .and_then(|s| StatusCode::from_u16(s as u16).ok())
                .unwrap_or(StatusCode::OK);
            let bytes = body_bytes(respond.get("body").unwrap_or(&Value::Null));
            let mut res = Response::new(full(bytes.clone()));
            *res.status_mut() = status;
            let headers = res.headers_mut();
            headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
            if let Some(extra) = respond.get("headers").and_then(Value::as_object) {
                for (k, v) in extra {
                    if let (Ok(name), Some(Ok(value))) = (
                        header::HeaderName::from_bytes(k.as_bytes()),
                        v.as_str().map(HeaderValue::from_str),
                    ) {
                        headers.insert(name, value);
                    }
                }
            }
            entry.status = Some(status.as_u16());
            entry.response_headers = redacted(res.headers());
            entry.response_size = bytes.len() as u64;
            if limit > 0 {
                entry.response_body = Some(bytes[..bytes.len().min(limit)].to_vec());
            }
            entry.mocked = true;
            entry.mock_id = Some(rule.id.clone());
            entry.duration_ms = started.elapsed().as_millis() as u64;
            entry.timings = Some(Timings::waited(ms(started.elapsed())));
            self.push(entry);
            return res;
        }

        // A request rewrite: headers merged, body replaced.
        let mut outgoing_body: ProxyBody = body.boxed();
        if let Some(rewrite) = rule.as_ref().and_then(|r| r.raw.get("rewriteRequest")) {
            if let Some(extra) = rewrite.get("headers").and_then(Value::as_object) {
                for (k, v) in extra {
                    if let (Ok(name), Some(Ok(value))) = (
                        header::HeaderName::from_bytes(k.as_bytes()),
                        v.as_str().map(HeaderValue::from_str),
                    ) {
                        parts.headers.insert(name, value);
                    }
                }
                entry.modified = true;
            }
            if let Some(new_body) = rewrite.get("body") {
                let bytes = body_bytes(new_body);
                parts
                    .headers
                    .insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
                parts.headers.remove(header::TRANSFER_ENCODING);
                parts
                    .headers
                    .entry(header::CONTENT_TYPE)
                    .or_insert(HeaderValue::from_static("application/json"));
                outgoing_body = full(bytes);
                entry.modified = true;
            }
            entry.mock_id = rule.as_ref().map(|r| r.id.clone());
        }
        entry.request_headers = redacted(&parts.headers);

        // When the request's body was all handed to the connection: the end of `send` (see
        // `send_ended`). A request without a body is sent with its head.
        let has_body = !outgoing_body.is_end_stream();
        let sent_at: Arc<Mutex<Option<Instant>>> = Arc::new(Mutex::new(None));
        let mark_sent = sent_at.clone();
        let request_body = TeeBody::new(outgoing_body, limit).on_end(move |_, _| {
            *mark_sent.lock().unwrap() = Some(Instant::now());
        });
        let out = Request::from_parts(parts, BodyExt::boxed(request_body));
        let tls = (scheme == "https").then(|| self.tls_client.clone());
        let Exchange {
            res,
            dns,
            tcp,
            ssl,
            sending,
            answered,
        } = match send_upstream(&upstream, tls, &host, port, &path, out, &self.closed).await {
            Ok(exchange) => exchange,
            Err(refusal) => {
                self.fail(entry, started, refusal.kind, refusal.reason);
                return plain(refusal.status, &refusal.text);
            }
        };
        let mut timings = Timings {
            dns,
            // HAR's connect includes the TLS handshake.
            connect: Some(tcp + ssl.unwrap_or(0.0)),
            ssl,
            ..Timings::default()
        };
        let sent = send_ended(sending, answered, *sent_at.lock().unwrap(), has_body);
        timings.send = ms(sent - sending);
        timings.wait = ms(answered - sent);
        entry.timings = Some(timings.clone());
        entry.status = Some(res.status().as_u16());
        entry.response_headers = redacted(res.headers());

        if res.status() == StatusCode::SWITCHING_PROTOCOLS {
            entry.duration_ms = started.elapsed().as_millis() as u64;
            self.push(entry);
            let (rparts, _) = res.into_parts();
            return Response::from_parts(rparts, full(Bytes::new()));
        }

        // A response rewrite needs the whole body.
        if let Some(rewrite) = rule.as_ref().and_then(|r| r.raw.get("rewriteResponse")) {
            let (mut rparts, rbody) = res.into_parts();
            if let Some(status) = rewrite
                .get("status")
                .and_then(Value::as_u64)
                .and_then(|s| StatusCode::from_u16(s as u16).ok())
            {
                rparts.status = status;
            }
            if let Some(extra) = rewrite.get("headers").and_then(Value::as_object) {
                for (k, v) in extra {
                    if let (Ok(name), Some(Ok(value))) = (
                        header::HeaderName::from_bytes(k.to_ascii_lowercase().as_bytes()),
                        v.as_str().map(HeaderValue::from_str),
                    ) {
                        rparts.headers.insert(name, value);
                    }
                }
            }
            let original = collect_capped(rbody, REWRITE_LIMIT).await;
            let bytes = match (
                rewrite.get("bodyTransform").and_then(Value::as_str),
                rewrite.get("body"),
            ) {
                (Some("jsonMerge"), Some(patch)) => json_merge(&original, patch),
                (_, Some(body)) => body_bytes(body),
                _ => original,
            };
            rparts.headers.remove(header::CONTENT_LENGTH);
            rparts
                .headers
                .insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
            rparts.headers.remove(header::TRANSFER_ENCODING);
            entry.status = Some(rparts.status.as_u16());
            entry.response_headers = redacted(&rparts.headers);
            entry.response_size = bytes.len() as u64;
            if limit > 0 {
                entry.response_body = Some(bytes[..bytes.len().min(limit)].to_vec());
            }
            entry.modified = true;
            entry.mock_id = rule.as_ref().map(|r| r.id.clone());
            entry.duration_ms = started.elapsed().as_millis() as u64;
            // Receiving the original whole, before the rewrite is sent on.
            timings.receive = ms(answered.elapsed());
            entry.timings = Some(timings);
            self.push(entry);
            return Response::from_parts(rparts, full(bytes));
        }

        let (rparts, rbody) = res.into_parts();
        let me = self.clone();
        let tee = TeeBody::new(rbody.boxed(), limit).on_end(move |bytes, size| {
            let mut entry = entry;
            entry.response_size = size;
            if limit > 0 {
                entry.response_body = Some(bytes);
            }
            entry.duration_ms = started.elapsed().as_millis() as u64;
            timings.receive = ms(answered.elapsed());
            entry.timings = Some(timings);
            me.push(entry);
        });
        Response::from_parts(rparts, tee.boxed())
    }

    /// `CONNECT host:port`: decrypt, or pass the host through untouched.
    fn connect(self: Arc<Self>, req: Request<Incoming>, upstream: Upstream) -> Response<ProxyBody> {
        let Some(authority) = req.uri().authority().cloned() else {
            return plain(StatusCode::BAD_REQUEST, "CONNECT needs host:port");
        };
        let host = authority
            .host()
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_string();
        let port = authority.port_u16().unwrap_or(443);
        let me = self.clone();
        spawn_until(&self.closed, async move {
            let upgraded = match hyper::upgrade::on(req).await {
                Ok(u) => TokioIo::new(u),
                Err(e) => return debug!(error = %e, "CONNECT upgrade failed"),
            };
            if me.passes_through(&host) {
                me.pass_through(upgraded, &upstream, &host, port).await;
                return;
            }
            // Before the phone's handshake is accepted: once it is, a browser that tried HTTPS
            // on a port that only speaks plain HTTP has no TLS failure to fall back on.
            let probing = Instant::now();
            let reason = if me.mocks_host(&host, port) {
                None
            } else {
                me.answers_no_tls(&upstream, &host, port).await
            };
            if let Some(reason) = reason {
                let entry = me.new_entry("CONNECT", &format!("https://{host}:{port}"), &host);
                me.fail(entry, probing, "not_tls", reason);
                // Dropped unanswered: the phone's TLS fails as it would without the capture.
                return;
            }
            let config = match me.ca.server_config(&host) {
                Ok(c) => c,
                Err(e) => return warn!(host, error = %e, "no capture certificate"),
            };
            match timeout(
                HANDSHAKE_TIMEOUT,
                TlsAcceptor::from(config).accept(upgraded),
            )
            .await
            {
                Ok(Ok(tls)) => {
                    me.clone()
                        .serve_connection(tls, upstream, Some((host, port)))
                        .await
                }
                Ok(Err(e)) => {
                    // The phone refused our certificate: pinned, or the CA is not trusted. Its
                    // later connections pass through untouched.
                    me.passthrough
                        .lock()
                        .unwrap()
                        .insert(host.to_ascii_lowercase());
                    let mut entry =
                        me.new_entry("CONNECT", &format!("https://{host}:{port}"), &host);
                    entry.passthrough = true;
                    me.fail(entry, Instant::now(), "not_decrypted", format!(
                        "the phone did not accept the capture certificate ({e}); passed through from now on"
                    ));
                    info!(
                        host,
                        "capture: passing through a host that refused the certificate"
                    );
                }
                Err(_) => debug!(host, "capture: TLS handshake from the phone timed out"),
            }
        });
        Response::new(full(Bytes::new()))
    }

    /// Why `host:port` does not speak TLS, found by opening a verified TLS connection to it the
    /// way `send_upstream` would and dropping it: the server answered something that is not TLS,
    /// or closed under the handshake. None when it did speak TLS (remembered for the session, so
    /// asked once per `host:port`), and when the question cannot be put in `PROBE_TIMEOUT` (the
    /// dial failed or was slow, the name is no host name, the handshake was slow): those stay
    /// with the requests, which a mock may answer without the upstream. A certificate that did
    /// not verify is TLS too, refused per request as before.
    async fn answers_no_tls(&self, upstream: &Upstream, host: &str, port: u16) -> Option<String> {
        let key = format!("{}:{port}", host.to_ascii_lowercase());
        if self.speaks_tls.lock().unwrap().contains(&key) {
            return None;
        }
        let name = ServerName::try_from(host.to_string()).ok()?;
        let connector = TlsConnector::from(self.tls_client.clone());
        let probe = async {
            let (stream, _) = upstream.dial(host, port).await.ok()?;
            Some(connector.connect(name, stream).await)
        };
        match timeout(PROBE_TIMEOUT, probe).await {
            Ok(Some(Ok(_))) => {
                self.speaks_tls.lock().unwrap().insert(key);
                None
            }
            Ok(Some(Err(e))) if not_tls(&e) => Some(format!(
                "the server on port {port} did not answer TLS ({e}); the phone's handshake was \
                 refused so that it can use http:// instead"
            )),
            _ => None,
        }
    }

    async fn pass_through<S>(&self, mut phone: S, upstream: &Upstream, host: &str, port: u16)
    where
        S: AsyncRead + AsyncWrite + Unpin,
    {
        let started = Instant::now();
        let mut entry = self.new_entry("CONNECT", &format!("https://{host}:{port}"), host);
        entry.passthrough = true;
        match upstream.dial(host, port).await {
            Ok((mut remote, dns)) => {
                // Recorded now, completed at the close: a connection still open when the session
                // ends (a browser's keep-alive) would otherwise never appear. Its TLS is the
                // phone's own, never seen, so the tunnel's life after the connection is all
                // `receive`.
                let connected = Instant::now();
                let mut timings = Timings {
                    dns,
                    connect: Some((ms(started.elapsed()) - dns.unwrap_or(0.0)).max(0.0)),
                    ..Timings::default()
                };
                let id = entry.id.clone();
                entry.open = true;
                entry.timings = Some(timings.clone());
                self.push(entry);
                let (up, down) = tokio::io::copy_bidirectional(&mut phone, &mut remote)
                    .await
                    .unwrap_or((0, 0));
                let elapsed = started.elapsed().as_millis() as u64;
                timings.receive = ms(connected.elapsed());
                self.update(&id, |e| {
                    e.request_size = up;
                    e.response_size = down;
                    e.duration_ms = elapsed;
                    e.timings = Some(timings);
                    e.open = false;
                });
            }
            Err(f) => self.fail(entry, started, f.kind, f.reason),
        }
    }
}

/// A client handshake that failed because the far end does not speak TLS: bytes that are no TLS
/// record (a plain HTTP server's `400`), or the stream ending under it (closed, reset, a tunnel
/// gone), as the phone itself would have seen. An alert, a version the server refuses or a
/// certificate that did not verify all came from TLS.
fn not_tls(e: &std::io::Error) -> bool {
    match e
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<rustls::Error>())
    {
        Some(rustls::Error::InvalidMessage(_)) => true,
        Some(_) => false,
        None => true,
    }
}

async fn collect_capped<B>(body: B, limit: usize) -> Vec<u8>
where
    B: Body<Data = Bytes>,
{
    let mut out = Vec::new();
    let mut body = std::pin::pin!(body);
    while let Some(frame) = body.frame().await {
        let Ok(frame) = frame else { break };
        if let Ok(data) = frame.into_data() {
            if out.len() + data.len() > limit {
                break;
            }
            out.extend_from_slice(&data);
        }
    }
    out
}

/// What a tee'd body calls when it ends: its copy, and its full size.
type OnEnd = Box<dyn FnOnce(Vec<u8>, u64) + Send + Sync>;

/// A body passed on unchanged, keeping a copy of its first `limit` bytes; `on_end` gets the copy
/// and the full size when it ends (or is dropped early).
struct TeeBody {
    inner: ProxyBody,
    limit: usize,
    copy: Vec<u8>,
    size: u64,
    on_end: Option<OnEnd>,
}

impl TeeBody {
    fn new(inner: ProxyBody, limit: usize) -> Self {
        TeeBody {
            inner,
            limit,
            copy: Vec::new(),
            size: 0,
            on_end: None,
        }
    }

    fn on_end(mut self, f: impl FnOnce(Vec<u8>, u64) + Send + Sync + 'static) -> Self {
        self.on_end = Some(Box::new(f));
        self
    }

    fn finish(&mut self) {
        if let Some(f) = self.on_end.take() {
            f(std::mem::take(&mut self.copy), self.size);
        }
    }
}

impl Drop for TeeBody {
    fn drop(&mut self) {
        self.finish();
    }
}

impl Body for TeeBody {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<Option<std::result::Result<Frame<Bytes>, hyper::Error>>> {
        let polled = Pin::new(&mut self.inner).poll_frame(cx);
        match &polled {
            Poll::Ready(Some(Ok(frame))) => {
                if let Some(data) = frame.data_ref() {
                    self.size += data.len() as u64;
                    let room = self.limit.saturating_sub(self.copy.len());
                    let take = room.min(data.len());
                    if take > 0 {
                        let chunk = data.slice(..take);
                        self.copy.extend_from_slice(&chunk);
                    }
                }
            }
            Poll::Ready(None) | Poll::Ready(Some(Err(_))) => self.finish(),
            Poll::Pending => {}
        }
        polled
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

/// The plugin's scripts on a running capture: `network.capture` (docs/adr/0034). Answers fit in
/// `budget` bytes: the newest entries, bodies dropped first.
pub fn run_action(capture: &Capture, params: &Map<String, Value>, budget: usize) -> Result<Value> {
    let action = params.get("action").and_then(Value::as_str).unwrap_or("");
    Ok(match action {
        "add_mock" => json!(capture.add_rule(params.get("rule").unwrap_or(&Value::Null))?),
        "remove_mock" => {
            json!(capture.remove_rule(params.get("id").and_then(Value::as_str).unwrap_or("")))
        }
        "clear_mocks" => {
            capture.clear_rules();
            json!({ "ok": true })
        }
        "get_mocks" => json!(capture.rules()),
        "get_requests" => fit(capture.entries(), budget, |entries, bodies| {
            json!(entries.iter().map(|e| e.view(bodies)).collect::<Vec<_>>())
        }),
        "export_har" => fit(capture.entries(), budget, |entries, bodies| {
            let mut kept: Vec<Entry> = entries.to_vec();
            if !bodies {
                for e in &mut kept {
                    e.request_body = None;
                    e.response_body = None;
                }
            }
            har_of(&kept, &capture.session_id)
        }),
        // The dashboard's live view (DBG-009): changes after a cursor, then one entry's bodies.
        "list_since" => {
            let since = params.get("since").and_then(Value::as_u64).unwrap_or(0);
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(200)
                .clamp(1, 1000) as usize;
            // Room for the envelope around the entries.
            let page = capture.list_since(since, limit, budget.saturating_sub(1024));
            json!({
                "seq": page.seq,
                "dropped": page.dropped,
                "more": page.more,
                "log": {
                    "version": "1.2",
                    "creator": { "name": "Xenon", "version": crate::VERSION },
                    "entries": page.entries,
                },
            })
        }
        // An id no longer in the buffer answers null, not an error: an error is an older Node's.
        "get_entry" => {
            let id = params.get("id").and_then(Value::as_str).unwrap_or("");
            json!({ "entry": capture.entry(id, budget) })
        }
        other => bail!("unknown capture action {other:?}"),
    })
}

/// The largest answer of the newest entries within `budget`: with bodies if they fit, else
/// without, else fewer entries.
fn fit(entries: Vec<Entry>, budget: usize, render: impl Fn(&[Entry], bool) -> Value) -> Value {
    for bodies in [true, false] {
        let mut start = 0;
        while start <= entries.len() {
            let value = render(&entries[start..], bodies);
            if value.to_string().len() <= budget {
                return value;
            }
            start += (entries.len() - start).div_ceil(4).max(1);
        }
    }
    render(&[], false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn split_upstream_sends_allowed_hosts_through_the_tunnel() {
        let (dialer, mut relay) = TunnelDialer::fake(&["staging.internal:443"]);
        let upstream = Upstream::split(dialer, Upstream::direct(true, OwnGuard::Fixed(vec![])));
        let dial = upstream.dial("staging.internal", 443);
        let far_end = async {
            let (id, target) = relay.next_open().await;
            assert_eq!(target, "staging.internal:443");
            relay.accept(id);
        };
        let (dialled, ()) = tokio::join!(dial, far_end);
        let (_, dns) = dialled.expect("the tunnel dial");
        assert!(dns.is_none(), "a tunnel's far end looks the name up");
    }

    #[tokio::test]
    async fn split_upstream_sends_other_hosts_direct() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (dialer, mut relay) = TunnelDialer::fake(&["staging.internal:443"]);
        let upstream = Upstream::split(dialer, Upstream::direct(true, OwnGuard::Off));
        let (dialled, accepted) = tokio::join!(upstream.dial("127.0.0.1", port), listener.accept());
        let (_, dns) = dialled.expect("the direct dial");
        assert!(dns.is_some());
        accepted.unwrap();
        assert!(relay.saw_nothing(), "the tunnel was not asked");
    }

    #[tokio::test]
    async fn split_upstream_never_retries_a_failed_tunnel_dial_direct() {
        // "localhost" is in the tunnel and also reachable direct: only a fallback would connect.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (dialer, mut relay) = TunnelDialer::fake(&["localhost:*"]);
        let upstream = Upstream::split(dialer, Upstream::direct(true, OwnGuard::Off));
        let dial = upstream.dial("localhost", port);
        let far_end = async {
            let (id, _) = relay.next_open().await;
            relay.refuse(id, "connection refused");
        };
        let (dialled, ()) = tokio::join!(dial, far_end);
        let failure = dialled.err().expect("the tunnel refused");
        assert_eq!(failure.kind, "tunnel");
        let nothing = timeout(Duration::from_millis(200), listener.accept()).await;
        assert!(nothing.is_err(), "nothing connected direct");
    }

    #[tokio::test]
    async fn split_upstream_normalises_the_host() {
        let (dialer, mut relay) = TunnelDialer::fake(&["staging.internal:443"]);
        let upstream = Upstream::split(dialer, Upstream::direct(true, OwnGuard::Fixed(vec![])));
        let dial = upstream.dial("Staging.Internal.", 443);
        let far_end = async {
            let (id, _) = relay.next_open().await;
            relay.accept(id);
        };
        let (dialled, ()) = tokio::join!(dial, far_end);
        assert!(dialled.is_ok());
    }

    #[test]
    fn reads_user_ca_only_from_a_hub_that_sends_it() {
        let parse = |capture: Value| {
            let Value::Object(params) = json!({ "capture": capture }) else {
                unreachable!()
            };
            parse_config(&params).unwrap().unwrap().user_ca
        };
        assert!(!parse(json!({})), "an older Hub sends no user_ca");
        assert!(parse(json!({ "user_ca": true })));
        assert!(!parse(json!({ "user_ca": "yes" })));
    }

    #[test]
    fn matches_hosts_and_urls_like_the_plugin() {
        assert!(host_matches("*", "a.b"));
        assert!(host_matches("*.example.com", "api.example.com"));
        assert!(!host_matches("*.example.com", "a.b.example.com"));
        assert!(host_matches("**.example.com", "a.b.example.com"));
        assert!(host_matches("**.example.com", "example.com"));
        assert!(host_matches("API.Example.com", "api.example.com."));
        assert!(url_matches("https://a.com/x", "https://a.com/x"));
        assert!(!url_matches("https://a.com/x", "https://a.com/x/y"));
        assert!(url_matches("https://a.com/*/z", "https://a.com/y/z"));
        assert!(!url_matches("https://a.com/*", "https://a.com/y/z"));
        assert!(url_matches("https://a.com/**", "https://a.com/y/z?q=1"));
        assert!(url_matches("**/login", "https://a.com/api/login"));
    }

    #[test]
    fn refuses_the_nodes_own_and_private_networks() {
        let r = |s: &str| refused_address(s.parse().unwrap(), false, None);
        for bad in [
            "127.0.0.1",
            "10.1.2.3",
            "172.20.0.1",
            "192.168.1.1",
            "100.64.0.1",
            "169.254.169.254",
            "100.100.100.200",
            "0.0.0.0",
            "224.0.0.1",
            "::1",
            "fe80::1",
            "fd12::1",
            "fd00:ec2::254",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
        ] {
            assert!(r(bad).is_some(), "{bad}");
        }
        for good in ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"] {
            assert!(r(good).is_none(), "{good}");
        }
        assert!(refused_address("127.0.0.1".parse().unwrap(), true, None).is_none());
        assert!(refused_address("169.254.169.254".parse().unwrap(), true, None).is_some());
    }

    #[test]
    fn own_addresses_are_refused_even_with_private() {
        let own: Vec<IpAddr> = vec!["192.168.1.10".parse().unwrap()];
        let r = |s: &str| refused_address(s.parse().unwrap(), true, Some(&own));
        assert!(r("192.168.1.10").is_some());
        assert!(r("::ffff:192.168.1.10").is_some());
        assert!(r("192.168.1.11").is_none());
    }

    #[test]
    fn loopback_is_refused_with_the_own_guard_even_with_private() {
        let r = |s: &str| refused_address(s.parse().unwrap(), true, Some(&[]));
        for bad in ["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.9"] {
            assert!(r(bad).is_some(), "{bad}");
        }
        assert!(r("10.0.0.5").is_none());
        // Without the guard (the emulator tests' loopback servers) loopback stays reachable.
        assert!(refused_address("127.0.0.2".parse().unwrap(), true, None).is_none());
    }

    #[test]
    fn redacts_credentials_and_builds_a_har() {
        let mut headers = HeaderMap::new();
        headers.insert("authorization", HeaderValue::from_static("Bearer secret"));
        headers.insert("cookie", HeaderValue::from_static("sid=secret"));
        headers.insert("accept", HeaderValue::from_static("*/*"));
        let pairs = redacted(&headers);
        assert!(!format!("{pairs:?}").contains("secret"));
        assert!(pairs.contains(&("accept".into(), "*/*".into())));
        let ok = Entry {
            status: Some(200),
            request_headers: pairs,
            response_body: Some(b"{\"a\":1}".to_vec()),
            response_size: 7,
            ..empty("GET", "http://x.test/p?q=1")
        };
        let failed = Entry {
            failure: Some(Failure {
                kind: "refused_address",
                reason: "no".into(),
            }),
            ..empty("GET", "http://10.0.0.1/")
        };
        let refused = Entry {
            passthrough: true,
            failure: Some(Failure {
                kind: "not_decrypted",
                reason: "the phone did not accept the capture certificate".into(),
            }),
            ..empty("CONNECT", "https://pinned.test:443")
        };
        let har = har_of(&[ok, failed, refused], "s1");
        let entries = har["log"]["entries"].as_array().unwrap();
        // A refused address is left out as the plugin does; a host passed through is kept.
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[1]["request"]["method"], "CONNECT");
        assert_eq!(entries[1]["response"]["status"], 0);
        assert_eq!(entries[1]["_passthrough"], true);
        assert_eq!(entries[1]["_failure"], "not_decrypted");
        assert!(entries[1]["comment"]
            .as_str()
            .unwrap()
            .contains("did not accept the capture certificate"));
        assert_eq!(entries[0]["comment"], "");
        assert_eq!(har["log"]["version"], "1.2");
        assert_eq!(entries[0]["request"]["queryString"][0]["name"], "q");
        assert_eq!(entries[0]["response"]["content"]["text"], "{\"a\":1}");
        assert!(!har.to_string().contains("secret"));
    }

    fn empty(method: &str, url: &str) -> Entry {
        Entry {
            id: "e".into(),
            changed: 0,
            timings: None,
            started_at: Utc::now(),
            method: method.into(),
            url: url.into(),
            host: "x.test".into(),
            status: None,
            request_headers: vec![],
            response_headers: vec![],
            request_body: None,
            response_body: None,
            request_size: 0,
            response_size: 0,
            duration_ms: 0,
            mocked: false,
            mock_id: None,
            modified: false,
            passthrough: false,
            open: false,
            failure: None,
        }
    }

    #[test]
    fn makes_its_ca_on_a_fresh_state_path_with_a_private_key() {
        let base = std::env::temp_dir().join(format!("xenon-ca-{}", std::process::id()));
        let state = base.join("not-yet").join("node.json");
        let ca = CaptureCa::load_or_create(&state).expect("a missing directory is made");
        let key = state.with_extension("capture-ca.key");
        assert!(key.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&key).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        // The same key, and the very same certificate, on the next start: what a phone trusts
        // is byte for byte what the Node sends.
        let again = CaptureCa::load_or_create(&state).unwrap();
        assert_eq!(ca.ca_key.public_key_raw(), again.ca_key.public_key_raw());
        assert_eq!(ca.cert_der(), again.cert_der());
        assert_eq!(ca.cert_pem, again.cert_pem);
        // A certificate that is not this key's is replaced, and the replacement kept.
        std::fs::write(state.with_extension("capture-ca.pem"), "not a certificate").unwrap();
        let mended = CaptureCa::load_or_create(&state).unwrap();
        assert_eq!(
            mended.cert_der(),
            CaptureCa::load_or_create(&state).unwrap().cert_der()
        );
        assert!(mended
            .cert_der()
            .windows(mended.public_key_der().len())
            .any(|w| w == mended.public_key_der()));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn merges_json_like_the_plugin() {
        assert_eq!(
            json_merge(br#"{"a":1,"b":2}"#, &json!({"b":3})),
            br#"{"a":1,"b":3}"#.to_vec()
        );
        assert_eq!(
            json_merge(b"not json", &json!({"b":3})),
            br#"{"b":3}"#.to_vec()
        );
    }

    #[test]
    fn fits_answers_in_a_budget() {
        let big: Vec<Entry> = (0..50)
            .map(|i| Entry {
                response_body: Some(vec![b'x'; 10_000]),
                ..empty("GET", &format!("http://x.test/{i}"))
            })
            .collect();
        let v = fit(big, 100_000, |e, bodies| {
            json!(e.iter().map(|x| x.view(bodies)).collect::<Vec<_>>())
        });
        assert!(v.to_string().len() <= 100_000);
        assert!(!v.as_array().unwrap().is_empty());
    }

    fn bare_capture(buffer: usize) -> Arc<Capture> {
        let dir = tempfile::tempdir().unwrap();
        let ca = CaptureCa::load_or_create(&dir.path().join("node.json")).unwrap();
        let config = CaptureConfig {
            capture_bodies: true,
            body_limit: 4096,
            buffer,
            include: vec![],
            exclude: vec![],
            mocks: vec![],
            allow_private: true,
            user_ca: false,
        };
        Capture::new("s1", config, ca, client_config(&[]).unwrap()).unwrap()
    }

    fn ids(page: &LivePage) -> Vec<String> {
        page.entries
            .iter()
            .map(|e| e["_id"].as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn lists_changes_after_a_cursor_with_updates_in_change_order() {
        let capture = bare_capture(100);
        let mut ids_made = Vec::new();
        for i in 0..3 {
            let e = capture.new_entry("GET", &format!("http://x.test/{i}"), "x.test");
            ids_made.push(e.id.clone());
            capture.push(e);
        }
        let first = capture.list_since(0, 100, 1 << 20);
        assert_eq!(ids(&first), ids_made);
        assert_eq!((first.seq, first.dropped, first.more), (3, 0, false));
        assert!(first.entries[0].get("_open").is_some());

        // Nothing new: an empty page at the same cursor.
        let idle = capture.list_since(first.seq, 100, 1 << 20);
        assert!(idle.entries.is_empty());
        assert_eq!(idle.seq, first.seq);

        // An old entry completed in place comes back after the cursor, after a newer push.
        capture.update(&ids_made[0], |e| e.status = Some(204));
        let late = capture.new_entry("GET", "http://x.test/late", "x.test");
        let late_id = late.id.clone();
        capture.push(late);
        let next = capture.list_since(first.seq, 100, 1 << 20);
        assert_eq!(ids(&next), vec![ids_made[0].clone(), late_id.clone()]);
        assert_eq!(next.entries[0]["response"]["status"], 204);

        // Paged one at a time, the cursor is the last entry returned, never the newest change.
        let one = capture.list_since(first.seq, 1, 1 << 20);
        assert_eq!(ids(&one), vec![ids_made[0].clone()]);
        assert!(one.more);
        assert_eq!(one.seq, 4);
        let two = capture.list_since(one.seq, 1, 1 << 20);
        assert_eq!(ids(&two), vec![late_id]);
        assert!(!two.more);
        assert_eq!(two.seq, 5);
        // An update of an id gone from the buffer changes nothing, the sequence included.
        capture.update("gone", |e| e.status = Some(500));
        assert_eq!(capture.list_since(two.seq, 10, 1 << 20).seq, 5);
    }

    #[test]
    fn says_how_many_changes_a_reader_missed_to_the_buffer() {
        let capture = bare_capture(2);
        for i in 0..5 {
            capture.push(capture.new_entry("GET", &format!("http://x.test/{i}"), "x.test"));
        }
        // Three were pushed out before the reader ever looked; two after its cursor at 2.
        assert_eq!(capture.list_since(0, 100, 1 << 20).dropped, 3);
        assert_eq!(capture.list_since(2, 100, 1 << 20).dropped, 1);
        assert_eq!(capture.list_since(3, 100, 1 << 20).dropped, 0);
        // Paged, each eviction is counted once: by the page whose cursor passes it.
        let first = capture.list_since(0, 1, 1 << 20);
        let second = capture.list_since(first.seq, 1, 1 << 20);
        assert!(first.more && !second.more);
        assert_eq!(first.dropped + second.dropped, 3);
    }

    #[test]
    fn keeps_a_live_page_and_an_entry_inside_the_budget() {
        let capture = bare_capture(100);
        for i in 0..20 {
            let mut e = capture.new_entry("GET", &format!("http://x.test/{i}"), "x.test");
            e.response_body = Some(vec![b'x'; 3000]);
            capture.push(e);
        }
        // Pages never carry bodies.
        let page = capture.list_since(0, 100, 1 << 20);
        assert!(page.entries[0]["response"]["content"].get("text").is_none());
        // A small budget cuts the page; the cursor lets the next read carry on.
        let small = capture.list_since(0, 100, 3000);
        assert!(small.more && !small.entries.is_empty() && small.entries.len() < 20);
        let rest = capture.list_since(small.seq, 100, 1 << 20);
        assert_eq!(small.entries.len() + rest.entries.len(), 20);

        let id = ids(&page)[0].clone();
        let whole = capture.entry(&id, 1 << 20).unwrap();
        assert_eq!(
            whole["response"]["content"]["text"].as_str().unwrap().len(),
            3000
        );
        let cut = capture.entry(&id, 2000).unwrap();
        assert_eq!(cut["_bodiesOmitted"], true);
        assert!(cut["response"]["content"].get("text").is_none());
        assert!(capture.entry("nope", 1 << 20).is_none());

        let params = |v: Value| v.as_object().unwrap().clone();
        let none = run_action(
            &capture,
            &params(json!({"action": "get_entry", "id": "nope"})),
            1 << 20,
        )
        .unwrap();
        assert_eq!(none, json!({ "entry": null }));
        let listed = run_action(
            &capture,
            &params(json!({"action": "list_since", "since": 19})),
            1 << 20,
        )
        .unwrap();
        assert_eq!(listed["seq"], 20);
        assert_eq!(listed["log"]["entries"].as_array().unwrap().len(), 1);
        assert!(
            run_action(&capture, &params(json!({"action": "nope"})), 1 << 20)
                .unwrap_err()
                .to_string()
                .contains("unknown capture action")
        );
    }

    #[test]
    fn keeps_every_answer_inside_one_hub_message() {
        let capture = bare_capture(1000);
        for i in 0..300 {
            let mut e = capture.new_entry("GET", &format!("http://x.test/{i}"), "x.test");
            // Headers of 8 KiB each: 300 of them are well over one message.
            e.request_headers = vec![("x-big".into(), "h".repeat(8 * 1024))];
            if i == 0 {
                e.response_body = Some(vec![b'x'; 2 * 1024 * 1024]);
            }
            capture.push(e);
        }
        let params = |v: Value| v.as_object().unwrap().clone();
        let mut since = 0;
        let mut seen = 0;
        for _ in 0..10 {
            let page = run_action(
                &capture,
                &params(json!({"action": "list_since", "since": since, "limit": 1000})),
                ANSWER_BUDGET,
            )
            .unwrap();
            assert!(page.to_string().len() <= ANSWER_BUDGET);
            seen += page["log"]["entries"].as_array().unwrap().len();
            since = page["seq"].as_u64().unwrap();
            if page["more"] == false {
                break;
            }
        }
        assert_eq!(seen, 300, "paged with `more` until all were read");
        let id = capture.entries()[0].id.clone();
        let one = run_action(
            &capture,
            &params(json!({"action": "get_entry", "id": id})),
            ANSWER_BUDGET,
        )
        .unwrap();
        assert!(one.to_string().len() <= ANSWER_BUDGET);
        assert_eq!(one["entry"]["_bodiesOmitted"], true);
        for action in ["get_requests", "export_har"] {
            let v = run_action(
                &capture,
                &params(json!({ "action": action })),
                ANSWER_BUDGET,
            )
            .unwrap();
            assert!(v.to_string().len() <= ANSWER_BUDGET, "{action}");
        }
    }

    #[test]
    fn har_warns_when_nothing_reached_the_proxy() {
        let capture = bare_capture(10);
        capture.warn_no_traffic();
        assert_eq!(capture.har()["log"]["comment"], NO_TRAFFIC);
        assert_eq!(
            NO_TRAFFIC,
            "No connection from the phone reached the Node's proxy during this session. Check that the phone is on Wi-Fi (not cellular) and that its Wi-Fi proxy is set to Automatic with its Xenon PAC URL. If the phone changed address since it fetched its PAC file, turn its Wi-Fi off and on so it fetches it again."
        );
    }

    #[test]
    fn an_iphone_har_says_earlier_connections_are_left_out_after_any_warning() {
        let capture = bare_capture(10);
        capture.note_opened_before();
        assert_eq!(
            capture.har()["log"]["comment"],
            "Connections the phone opened before the capture began are not included."
        );
        capture.warn_no_traffic();
        assert_eq!(
            capture.har()["log"]["comment"],
            format!("{NO_TRAFFIC} {OPENED_BEFORE}")
        );
    }

    #[test]
    fn an_android_har_carries_no_log_comment() {
        let capture = bare_capture(10);
        capture.push(capture.new_entry("GET", "http://x.test/", "x.test"));
        assert!(capture.har()["log"].get("comment").is_none());
    }

    /// `close` cuts a pass-through tunnel before its close is recorded: a HAR read after it must
    /// not show the tunnel as still open. Before the close (Android reads at the session's end),
    /// an open tunnel stays open.
    #[test]
    fn a_tunnel_cut_by_close_is_not_left_open_in_the_har() {
        let capture = bare_capture(10);
        let mut tunnel = capture.new_entry("CONNECT", "https://x.test:443", "x.test");
        tunnel.open = true;
        tunnel.passthrough = true;
        capture.push(tunnel);
        assert_eq!(capture.har()["log"]["entries"][0]["_open"], true);
        capture.close();
        let har = capture.har();
        let entry = &har["log"]["entries"][0];
        assert_eq!(entry["_open"], false);
        assert_eq!(entry["comment"], "passed through without decryption");
    }

    #[test]
    fn tells_a_reader_that_an_open_tunnel_left_the_buffer() {
        let capture = bare_capture(1);
        let mut tunnel = capture.new_entry("CONNECT", "https://x.test:443", "x.test");
        tunnel.open = true;
        capture.push(tunnel);
        let seen = capture.list_since(0, 10, 1 << 20);
        assert_eq!(seen.entries[0]["_open"], true);
        // Pushed out while open: never closed for the reader, so counted as a change it missed.
        capture.push(capture.new_entry("GET", "http://x.test/", "x.test"));
        let next = capture.list_since(seen.seq, 10, 1 << 20);
        assert_eq!(next.dropped, 1);
        assert_eq!(next.entries.len(), 1);
        // A closed entry pushed out after the reader saw it is not news.
        let later = capture.list_since(next.seq, 10, 1 << 20);
        capture.push(capture.new_entry("GET", "http://x.test/2", "x.test"));
        assert_eq!(capture.list_since(later.seq, 10, 1 << 20).dropped, 0);
    }

    #[test]
    fn ends_send_at_the_body_or_the_answer_never_at_the_head_for_a_body() {
        let sending = Instant::now();
        let body_done = sending + Duration::from_millis(5);
        let answered = sending + Duration::from_millis(20);
        assert_eq!(
            send_ended(sending, answered, Some(body_done), true),
            body_done
        );
        // An early reply while the body still streamed: sending lasted until the answer.
        assert_eq!(send_ended(sending, answered, None, true), answered);
        // No body: sent with the head.
        assert_eq!(send_ended(sending, answered, None, false), sending);
        // A body that ended after the answer is cut at the answer.
        let late = answered + Duration::from_millis(5);
        assert_eq!(send_ended(sending, answered, Some(late), true), answered);
    }

    #[test]
    fn fills_har_timings_with_minus_one_for_phases_that_did_not_happen() {
        let timed = Entry {
            timings: Some(Timings {
                dns: None,
                connect: Some(12.5),
                ssl: Some(8.0),
                send: 1.0,
                wait: 30.0,
                receive: 4.5,
            }),
            ..empty("GET", "https://x.test/")
        };
        let har = timed.har();
        assert_eq!(har["timings"]["dns"], -1);
        assert_eq!(har["timings"]["blocked"], -1);
        assert_eq!(har["timings"]["ssl"], 8.0);
        // `time` sums the phases, `ssl` being inside `connect`.
        assert_eq!(har["time"], 48.0);
        // No timings (an exchange that failed first): its time as waiting, phases absent.
        let failed = Entry {
            duration_ms: 7,
            ..empty("GET", "http://x.test/")
        };
        let har = failed.har();
        assert_eq!(har["timings"]["wait"], 7.0);
        assert_eq!(har["timings"]["connect"], -1);
        assert_eq!(har["time"], 7.0);
    }
}

#[cfg(test)]
mod proxy_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// A test upstream on 127.0.0.1: answers `{"path": "<path>", "auth": <had Authorization>}`.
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
        let body =
            json!({ "path": path, "auth": head.to_ascii_lowercase().contains("authorization:") })
                .to_string();
        let res = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: sid=secret\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = s.write_all(res.as_bytes()).await;
        let _ = s.shutdown().await;
    }

    async fn http_upstream() -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                tokio::spawn(answer(s));
            }
        });
        port
    }

    /// A TLS upstream with a certificate from its own test CA, which only the capture trusts.
    async fn https_upstream() -> (u16, CertificateDer<'static>) {
        let ca_key = KeyPair::generate().unwrap();
        let mut ca = CertificateParams::default();
        ca.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        let ca_cert = ca.self_signed(&ca_key).unwrap();
        let leaf_key = KeyPair::generate().unwrap();
        let leaf = CertificateParams::new(vec!["localhost".into()])
            .unwrap()
            .signed_by(&leaf_key, &ca_cert, &ca_key)
            .unwrap();
        let config = rustls::ServerConfig::builder_with_provider(Arc::new(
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
        let acceptor = TlsAcceptor::from(Arc::new(config));
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    if let Ok(tls) = acceptor.accept(s).await {
                        answer(tls).await;
                    }
                });
            }
        });
        (port, ca_cert.der().clone())
    }

    async fn proxy(
        allow_private: bool,
        upstream_ca: Option<CertificateDer<'static>>,
    ) -> (Arc<Capture>, u16, String) {
        let dir = tempfile::tempdir().unwrap();
        let ca = CaptureCa::load_or_create(&dir.path().join("node.json")).unwrap();
        let pem = ca.cert_pem.clone();
        let extra: Vec<_> = upstream_ca.into_iter().collect();
        let config = CaptureConfig {
            capture_bodies: true,
            body_limit: 4096,
            buffer: 100,
            include: vec![],
            exclude: vec![],
            mocks: vec![],
            allow_private,
            user_ca: false,
        };
        let capture = Capture::new("s1", config, ca, client_config(&extra).unwrap()).unwrap();
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        capture.clone().serve(l, None);
        std::mem::forget(dir);
        (capture, port, pem)
    }

    async fn json_of(res: reqwest::Response) -> Value {
        serde_json::from_str(&res.text().await.unwrap()).unwrap()
    }

    fn client(proxy_port: u16, trust: Option<&str>) -> reqwest::Client {
        let mut b = reqwest::Client::builder()
            .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{proxy_port}")).unwrap())
            .timeout(Duration::from_secs(10));
        if let Some(pem) = trust {
            b = b.add_root_certificate(reqwest::Certificate::from_pem(pem.as_bytes()).unwrap());
        }
        b.build().unwrap()
    }

    #[tokio::test]
    async fn captures_plain_http_with_credentials_redacted() {
        let up = http_upstream().await;
        let (capture, port, _) = proxy(true, None).await;
        let res = client(port, None)
            .get(format!("http://localhost:{up}/hello?x=1"))
            .header("authorization", "Bearer secret")
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        let body = json_of(res).await;
        assert_eq!(body["path"], "/hello?x=1");
        assert_eq!(body["auth"], true, "the upstream gets the real header");
        tokio::time::sleep(Duration::from_millis(100)).await;
        let entries = capture.entries();
        assert_eq!(entries.len(), 1);
        let e = &entries[0];
        assert_eq!((e.method.as_str(), e.status), ("GET", Some(200)));
        assert_eq!(e.url, format!("http://localhost:{up}/hello?x=1"));
        assert!(String::from_utf8_lossy(e.response_body.as_ref().unwrap()).contains("/hello"));
        let all = format!("{:?}{:?}", e.request_headers, e.response_headers);
        assert!(
            all.contains("[redacted]") && !all.contains("secret"),
            "{all}"
        );
        // Plain HTTP: a lookup and a connection, no TLS; the HAR's time is its phases' sum.
        let t = e.timings.clone().expect("a forwarded exchange is timed");
        assert!(t.dns.is_some() && t.connect.is_some() && t.ssl.is_none());
        assert!(t.send >= 0.0 && t.wait >= 0.0 && t.receive >= 0.0);
        let har = capture.har();
        let timings = &har["log"]["entries"][0]["timings"];
        assert_eq!(timings["ssl"], -1);
        let sum: f64 = ["dns", "connect", "send", "wait", "receive"]
            .iter()
            .map(|k| timings[k].as_f64().unwrap().max(0.0))
            .sum();
        let time = har["log"]["entries"][0]["time"].as_f64().unwrap();
        assert!((time - sum).abs() < 1e-6, "{time} != {sum}");
    }

    #[tokio::test]
    async fn answers_from_a_mock_and_rewrites_json() {
        let up = http_upstream().await;
        let (capture, port, _) = proxy(true, None).await;
        capture
            .add_rule(&json!({ "id": "m1", "match": { "url": format!("http://localhost:{up}/api/**"), "method": "get" },
                               "respondWith": { "status": 418, "body": { "mocked": true } } }))
            .unwrap();
        capture
            .add_rule(&json!({ "match": { "url": format!("http://localhost:{up}/merge") },
                               "rewriteResponse": { "bodyTransform": "jsonMerge", "body": { "auth": "merged" } } }))
            .unwrap();
        let c = client(port, None);
        let mocked = c
            .get(format!("http://localhost:{up}/api/v1/user"))
            .send()
            .await
            .unwrap();
        assert_eq!(mocked.status(), 418);
        assert_eq!(json_of(mocked).await, json!({ "mocked": true }));
        let merged = json_of(
            c.get(format!("http://localhost:{up}/merge"))
                .send()
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(merged, json!({ "path": "/merge", "auth": "merged" }));
        let entries = capture.entries();
        assert!(entries[0].mocked && entries[0].mock_id.as_deref() == Some("m1"));
        assert!(entries[1].modified);
    }

    #[test]
    fn with_the_ca_system_wide_google_and_android_endpoints_pass_through() {
        let dir = tempfile::tempdir().unwrap();
        let ca = CaptureCa::load_or_create(&dir.path().join("node.json")).unwrap();
        let config = |include: Vec<String>| CaptureConfig {
            capture_bodies: true,
            body_limit: 4096,
            buffer: 100,
            include,
            exclude: vec![],
            mocks: vec![],
            allow_private: false,
            user_ca: false,
        };
        let client = client_config(&[]).unwrap();
        let open = Capture::new("s1", config(vec![]), ca.clone(), client.clone()).unwrap();
        // Before the CA is system-wide, nothing changes.
        assert!(!open.passes_through("play.googleapis.com"));
        open.set_system_trust(true);
        for host in [
            "play.googleapis.com",
            "accounts.google.com",
            "google.com",
            "fonts.gstatic.com",
            "android.clients.google.com",
            "connectivitycheck.android.com",
        ] {
            assert!(open.passes_through(host), "{host}");
            // Still recorded, as a pass-through: its name, never its contents.
            assert!(open.recorded(host), "{host}");
        }
        assert!(!open.passes_through("api.example.com"));
        assert!(!open.passes_through("notgoogle.com"));
        // A session that named its hosts decrypts those only, as before; a Google API it named
        // is decrypted.
        let named = Capture::new(
            "s2",
            config(vec!["**.example.com".into(), "maps.googleapis.com".into()]),
            ca,
            client,
        )
        .unwrap();
        named.set_system_trust(true);
        assert!(!named.passes_through("api.example.com"));
        assert!(!named.passes_through("maps.googleapis.com"));
        assert!(named.passes_through("accounts.google.com"));
        assert!(named.passes_through("other.org"));
    }

    #[tokio::test]
    async fn decrypts_https_for_a_client_that_trusts_the_ca_and_verifies_upstream() {
        let (up, upstream_ca) = https_upstream().await;
        let (capture, port, pem) = proxy(true, Some(upstream_ca)).await;
        let body = json_of(
            client(port, Some(&pem))
                .get(format!("https://localhost:{up}/secure"))
                .send()
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(body["path"], "/secure");
        tokio::time::sleep(Duration::from_millis(100)).await;
        let e = &capture.entries()[0];
        assert_eq!(e.url, format!("https://localhost:{up}/secure"));
        assert_eq!(e.status, Some(200));
        // The upstream TLS handshake is timed, and inside `connect`.
        let t = e.timings.clone().unwrap();
        assert!(t.ssl.unwrap() >= 0.0 && t.connect.unwrap() >= t.ssl.unwrap());

        // An upstream whose certificate does not verify is never re-signed for the phone.
        let (_, strict_port, strict_pem) = proxy(true, None).await;
        let res = client(strict_port, Some(&strict_pem))
            .get(format!("https://localhost:{up}/secure"))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 502);
    }

    #[tokio::test]
    async fn passes_a_host_through_after_its_client_refuses_the_certificate() {
        let (up, upstream_ca) = https_upstream().await;
        let (capture, port, _) = proxy(true, Some(upstream_ca.clone())).await;
        // A client that trusts only the real server's CA, as a pinned app would.
        let pinned = || {
            reqwest::Client::builder()
                .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{port}")).unwrap())
                .tls_built_in_root_certs(false)
                .add_root_certificate(reqwest::Certificate::from_der(&upstream_ca).unwrap())
                .build()
                .unwrap()
        };
        assert!(pinned()
            .get(format!("https://localhost:{up}/a"))
            .send()
            .await
            .is_err());
        tokio::time::sleep(Duration::from_millis(100)).await;
        let refused = &capture.entries()[0];
        assert_eq!(refused.failure.as_ref().unwrap().kind, "not_decrypted");
        // The refusal is in the HAR, not only in getRequests: the host is not invisible.
        let har = capture.har();
        let first = &har["log"]["entries"][0];
        assert_eq!(first["request"]["method"], "CONNECT");
        assert_eq!(first["_failure"], "not_decrypted");

        // From now on that host is passed through, and the app works end to end; the closed
        // connection carries its sizes.
        let ok = pinned()
            .get(format!("https://localhost:{up}/b"))
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), 200);
        tokio::time::sleep(Duration::from_millis(200)).await;
        let done = capture
            .entries()
            .into_iter()
            .find(|e| e.passthrough && e.failure.is_none())
            .unwrap();
        assert!(!done.open && done.request_size > 0 && done.response_size > 0);

        // A tunnel still open when the capture is read (a browser's keep-alive at a session's
        // end) is in it already, marked open; its close fills in the time.
        let mut tunnel = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        tunnel
            .write_all(
                format!("CONNECT localhost:{up} HTTP/1.1\r\nHost: localhost:{up}\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
        let mut reply = [0u8; 64];
        let n = tunnel.read(&mut reply).await.unwrap();
        assert!(String::from_utf8_lossy(&reply[..n]).starts_with("HTTP/1.1 200"));
        tokio::time::sleep(Duration::from_millis(150)).await;
        let open = capture
            .entries()
            .into_iter()
            .rev()
            .find(|e| e.passthrough && e.failure.is_none())
            .unwrap();
        assert!(
            open.open,
            "an open pass-through tunnel is recorded before it closes"
        );
        let har = capture.har();
        let last = har["log"]["entries"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()
            .clone();
        assert!(last["comment"].as_str().unwrap().contains("still open"));
        let cursor = capture.list_since(0, 1000, 1 << 20).seq;
        drop(tunnel);
        tokio::time::sleep(Duration::from_millis(200)).await;
        let closed = capture
            .entries()
            .into_iter()
            .find(|e| e.id == open.id)
            .unwrap();
        assert!(!closed.open);
        assert!(closed.duration_ms >= 150);
        // A live reader past its open record sees the close as a change of the same id.
        let page = capture.list_since(cursor, 1000, 1 << 20);
        let reread = page
            .entries
            .iter()
            .find(|e| e["_id"] == json!(open.id))
            .expect("the closed tunnel comes back after the cursor");
        assert_eq!(reread["_open"], false);
        // Its life after connecting is `receive`; the phases add up to its whole time.
        assert!(reread["timings"]["receive"].as_f64().unwrap() > 0.0);
        assert!(reread["time"].as_f64().unwrap() >= 150.0);
        assert_eq!(reread["timings"]["ssl"], -1);
    }

    #[tokio::test]
    async fn refuses_private_addresses_from_the_node() {
        let up = http_upstream().await;
        let (capture, port, _) = proxy(false, None).await;
        let res = client(port, None)
            .get(format!("http://127.0.0.1:{up}/"))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 502);
        assert_eq!(
            capture.entries()[0].failure.as_ref().unwrap().kind,
            "refused_address"
        );
    }
    /// A server that speaks only plain HTTP on its port, like a staging server at
    /// `http://name:8098/`: a TLS ClientHello gets a `400` and a close, as most servers answer it.
    async fn plain_only_upstream() -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                tokio::spawn(async move {
                    let mut first = [0u8; 1];
                    if s.peek(&mut first).await.ok() != Some(1) {
                        return;
                    }
                    if first[0] == 0x16 {
                        let _ = s
                            .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
                            .await;
                        let _ = s.shutdown().await;
                    } else {
                        answer(s).await;
                    }
                });
            }
        });
        port
    }

    #[tokio::test]
    async fn refuses_the_phones_handshake_when_the_port_speaks_no_tls() {
        let up = plain_only_upstream().await;
        let (capture, port, pem) = proxy(true, None).await;
        let phone = client(port, Some(&pem));
        // HTTPS first, as Safari tries: the phone's own handshake fails, so it has a TLS failure
        // to fall back on, rather than a decrypted 502.
        let tried = phone.get(format!("https://localhost:{up}/")).send().await;
        assert!(
            tried.is_err(),
            "the phone's handshake was refused: {tried:?}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
        let refused = &capture.entries()[0];
        assert_eq!(refused.method, "CONNECT");
        assert_eq!(refused.failure.as_ref().unwrap().kind, "not_tls");
        assert!(!refused.passthrough);
        // It is in the HAR, with the reason, so the host is not invisible.
        let har = capture.har();
        let first = &har["log"]["entries"][0];
        assert_eq!(first["_failure"], "not_tls");
        assert_eq!(first["response"]["status"], 0);
        assert!(first["comment"]
            .as_str()
            .unwrap()
            .contains("did not answer TLS"));

        // The fallback over plain HTTP is captured as usual.
        let fell_back = phone
            .get(format!("http://localhost:{up}/page"))
            .send()
            .await
            .unwrap();
        assert_eq!(fell_back.status(), 200);

        // The host is not passed through from then on: the next CONNECT is asked again (a TLS
        // port of the same name must still be decrypted).
        assert!(phone
            .get(format!("https://localhost:{up}/again"))
            .send()
            .await
            .is_err());
        tokio::time::sleep(Duration::from_millis(100)).await;
        let entries = capture.entries();
        assert_eq!(
            entries
                .iter()
                .filter(|e| e.failure.as_ref().is_some_and(|f| f.kind == "not_tls"))
                .count(),
            2
        );
        assert!(entries.iter().all(|e| !e.passthrough));
    }

    #[tokio::test]
    async fn refuses_the_phones_handshake_when_the_port_closes_on_a_client_hello() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let mut some = [0u8; 8];
                let _ = s.read(&mut some).await;
                drop(s);
            }
        });
        let (capture, port, pem) = proxy(true, None).await;
        assert!(client(port, Some(&pem))
            .get(format!("https://localhost:{up}/"))
            .send()
            .await
            .is_err());
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            capture.entries()[0].failure.as_ref().unwrap().kind,
            "not_tls"
        );
    }

    #[tokio::test]
    async fn a_mocked_host_is_not_probed_and_its_mock_still_answers() {
        // A server that would refuse TLS, counting every connection it gets.
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up = l.local_addr().unwrap().port();
        let contacted = Arc::new(AtomicU64::new(0));
        let seen = contacted.clone();
        tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                seen.fetch_add(1, Ordering::SeqCst);
                drop(s);
            }
        });
        let (capture, port, pem) = proxy(true, None).await;
        capture
            .add_rule(&json!({
                "match": { "url": format!("https://localhost:{up}/*") },
                "respondWith": { "status": 200, "body": { "mocked": true } },
            }))
            .unwrap();
        let res = client(port, Some(&pem))
            .get(format!("https://localhost:{up}/api"))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        assert_eq!(json_of(res).await["mocked"], true);
        assert_eq!(
            contacted.load(Ordering::SeqCst),
            0,
            "the server was not contacted"
        );
    }

    #[tokio::test]
    async fn still_decrypts_a_port_that_speaks_tls_after_asking_it() {
        let (up, upstream_ca) = https_upstream().await;
        let (capture, port, pem) = proxy(true, Some(upstream_ca)).await;
        let res = client(port, Some(&pem))
            .get(format!("https://localhost:{up}/secure"))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        assert_eq!(json_of(res).await["path"], "/secure");
        tokio::time::sleep(Duration::from_millis(100)).await;
        let entries = capture.entries();
        assert_eq!(entries.len(), 1, "only the decrypted request: {entries:?}");
        assert_eq!(entries[0].url, format!("https://localhost:{up}/secure"));
        assert!(entries[0].failure.is_none() && !entries[0].passthrough);
    }

    #[tokio::test]
    async fn an_upstream_certificate_that_does_not_verify_is_still_refused_per_request() {
        // A TLS server whose CA the capture does not trust: TLS all the same, so the phone's
        // handshake is accepted and the request answered 502, as before.
        let (up, _) = https_upstream().await;
        let (capture, port, pem) = proxy(true, None).await;
        let res = client(port, Some(&pem))
            .get(format!("https://localhost:{up}/"))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 502);
        assert_eq!(
            capture.entries()[0].failure.as_ref().unwrap().kind,
            "upstream_tls"
        );
    }
}
