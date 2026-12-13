//! iPhone network capture, host side: configuration and what each phone has been set up with.
//!
//! A real iPhone is captured by pointing its Wi-Fi at a per-phone proxy port on this host through
//! a PAC file. That needs the Node's capture CA trusted on the phone and the phone's Wi-Fi proxy
//! set once by hand; this module keeps the record of that setup.

use crate::capture::CaptureCa;
use anyhow::{bail, Context, Result};
use chrono::{DateTime, Duration, Utc};
use ipnet::IpNet;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::ops::RangeInclusive;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration as StdDuration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

const DEFAULT_PORTS: RangeInclusive<u16> = 19100..=19199;
const DEFAULT_PAC_PORT: u16 = 19099;
/// A phone whose PAC file nobody fetched for this long has been unset (or is gone): its record,
/// and its port, are freed.
const UNSEEN_AFTER_DAYS: i64 = 30;

/// `XENON_IOS_CAPTURE_*`: off unless `_BIND` is set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IosProxyConfig {
    /// The one host address the PAC server and the proxy listeners bind to.
    pub bind: IpAddr,
    /// Who may connect to them: the lab's phones' network. Required, since a listener on a LAN
    /// address would otherwise be an open proxy for everyone on it.
    pub allow: Vec<IpNet>,
    /// One port per phone, from this range.
    pub ports: RangeInclusive<u16>,
    pub pac_port: u16,
    /// Whether a captured phone may reach private addresses (the lab's own servers).
    pub allow_private: bool,
}

/// Read the configuration through `env`, so a test needs no process environment.
pub fn parse_config(env: impl Fn(&str) -> Option<String>) -> Result<Option<IosProxyConfig>> {
    let get = |name: &str| env(name).filter(|v| !v.trim().is_empty());
    let Some(bind) = get("XENON_IOS_CAPTURE_BIND") else {
        return Ok(None);
    };
    let bind: IpAddr = bind
        .trim()
        .parse()
        .context("XENON_IOS_CAPTURE_BIND must be an IP address")?;
    let allow = get("XENON_IOS_CAPTURE_ALLOW")
        .context("XENON_IOS_CAPTURE_ALLOW is required with XENON_IOS_CAPTURE_BIND")?;
    let allow = allow
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(parse_net)
        .collect::<Result<Vec<_>>>()?;
    if allow.is_empty() {
        bail!("XENON_IOS_CAPTURE_ALLOW names no network");
    }
    let ports = match get("XENON_IOS_CAPTURE_PORTS") {
        Some(range) => parse_ports(&range)?,
        None => DEFAULT_PORTS,
    };
    let pac_port = match get("XENON_IOS_CAPTURE_PAC_PORT") {
        Some(p) => p
            .trim()
            .parse::<u16>()
            .ok()
            .filter(|p| *p > 0)
            .context("XENON_IOS_CAPTURE_PAC_PORT must be a port number")?,
        None => DEFAULT_PAC_PORT,
    };
    if ports.contains(&pac_port) {
        bail!("XENON_IOS_CAPTURE_PAC_PORT {pac_port} is inside XENON_IOS_CAPTURE_PORTS");
    }
    Ok(Some(IosProxyConfig {
        bind,
        allow,
        ports,
        pac_port,
        allow_private: get("XENON_IOS_CAPTURE_PRIVATE").as_deref().map(str::trim) != Some("0"),
    }))
}

/// `192.168.1.0/24`, or a single address (a /32 or /128).
fn parse_net(text: &str) -> Result<IpNet> {
    if let Ok(net) = text.parse::<IpNet>() {
        return Ok(net);
    }
    let addr: IpAddr = text.parse().with_context(|| {
        format!("XENON_IOS_CAPTURE_ALLOW: {text:?} is not an address or network")
    })?;
    Ok(IpNet::from(addr))
}

fn parse_ports(text: &str) -> Result<RangeInclusive<u16>> {
    let bad = || format!("XENON_IOS_CAPTURE_PORTS must look like 19100-19199, not {text:?}");
    let (from, to) = text.trim().split_once('-').with_context(bad)?;
    let from: u16 = from
        .trim()
        .parse()
        .ok()
        .filter(|p| *p > 0)
        .with_context(bad)?;
    let to: u16 = to.trim().parse().ok().with_context(bad)?;
    if from > to {
        bail!("{}", bad());
    }
    Ok(from..=to)
}

/// The hex SHA-256 of the capture CA's certificate: what a phone was set up to trust. A new CA
/// (the key file was lost) makes every phone's trust stale.
pub fn ca_sha256(ca: &CaptureCa) -> String {
    Sha256::digest(ca.cert_der())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// What one phone has been set up with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PhoneSetup {
    pub port: u16,
    /// The CA the phone was last set up to trust.
    pub ca_sha256: String,
    /// When the phone last fetched its PAC file: proof its Wi-Fi proxy is set.
    pub pac_seen_at: Option<DateTime<Utc>>,
    /// Where that fetch came from. Without one, no address may use the phone's port.
    pub pac_addr: Option<IpAddr>,
}

/// Per-phone ports and setup, persisted at `<state>.ios-proxy.json` (0600).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Registry {
    #[serde(skip)]
    path: PathBuf,
    /// Set from the configuration; not persisted, so changing the range moves ports on next use.
    #[serde(skip, default = "default_ports")]
    ports: RangeInclusive<u16>,
    phones: BTreeMap<String, PhoneSetup>,
}

fn default_ports() -> RangeInclusive<u16> {
    DEFAULT_PORTS
}

impl Registry {
    pub fn path_for(state_path: &Path) -> PathBuf {
        state_path.with_extension("ios-proxy.json")
    }

    /// Read the record at `path`; a missing file is an empty record.
    pub fn load(path: &Path) -> Result<Self> {
        let mut registry = match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice::<Registry>(&bytes)
                .with_context(|| format!("reading {}", path.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Registry {
                path: PathBuf::new(),
                ports: DEFAULT_PORTS,
                phones: BTreeMap::new(),
            },
            Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
        };
        registry.path = path.to_path_buf();
        Ok(registry)
    }

    pub fn with_ports(mut self, ports: RangeInclusive<u16>) -> Self {
        self.ports = ports;
        self
    }

    /// The phone's own port: the one it has, else the lowest free one in the range. Never two
    /// phones on one port, and never a port outside the configured range.
    pub fn port_for(&mut self, udid: &str) -> Result<u16> {
        if let Some(phone) = self.phones.get(udid) {
            if self.ports.contains(&phone.port) {
                return Ok(phone.port);
            }
        }
        let port = self
            .ports
            .clone()
            .find(|p| {
                !self
                    .phones
                    .iter()
                    .any(|(other, phone)| other != udid && phone.port == *p)
            })
            .with_context(|| {
                format!(
                    "no free capture port in {}-{}",
                    self.ports.start(),
                    self.ports.end()
                )
            })?;
        let phone = self.phones.entry(udid.to_string()).or_insert(PhoneSetup {
            port,
            ca_sha256: String::new(),
            pac_seen_at: None,
            pac_addr: None,
        });
        phone.port = port;
        Ok(port)
    }

    /// The phone is to be set up again (against `ca_sha256`): until it fetches its PAC file it is
    /// not set up. Keeps its port, which the phone's Wi-Fi settings may name.
    pub fn reset(&mut self, udid: &str, ca_sha256: &str) {
        if let Ok(port) = self.port_for(udid) {
            self.phones.insert(
                udid.to_string(),
                PhoneSetup {
                    port,
                    ca_sha256: ca_sha256.to_string(),
                    pac_seen_at: None,
                    pac_addr: None,
                },
            );
        }
    }

    /// The phone fetched its PAC file from `from`.
    pub fn pac_served(&mut self, udid: &str, from: IpAddr, now: DateTime<Utc>) {
        if let Some(phone) = self.phones.get_mut(udid) {
            phone.pac_seen_at = Some(now);
            phone.pac_addr = Some(from);
        }
    }

    /// Set up means it fetched its PAC file and was set up against this very CA.
    pub fn is_set_up(&self, udid: &str, ca_sha256: &str) -> bool {
        self.phones
            .get(udid)
            .is_some_and(|p| p.pac_seen_at.is_some() && p.ca_sha256 == ca_sha256)
    }

    pub fn phone(&self, udid: &str) -> Option<&PhoneSetup> {
        self.phones.get(udid)
    }

    /// Every phone on record.
    pub fn udids(&self) -> Vec<String> {
        self.phones.keys().cloned().collect()
    }

    /// Forget phones whose PAC file was last fetched more than 30 days ago.
    pub fn prune(&mut self, now: DateTime<Utc>) {
        let cutoff = now - Duration::days(UNSEEN_AFTER_DAYS);
        self.phones
            .retain(|_, p| p.pac_seen_at.is_none_or(|seen| seen >= cutoff));
    }

    /// Write atomically, readable only by this user.
    pub fn save(&self) -> Result<()> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        }
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(self)?)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        }
        std::fs::rename(&tmp, &self.path)
            .with_context(|| format!("writing {}", self.path.display()))
    }
}

// ── PAC file ────────────────────────────────────────────────────────────────────────────────────

/// Hosts a phone must reach itself: capturing them would break push, iCloud and updates (and
/// pinned Apple clients refuse our certificate anyway).
pub const APPLE_HOSTS: &[&str] = &[
    "*.apple.com",
    "*.icloud.com",
    "*.mzstatic.com",
    "*.push.apple.com",
    "*.apple-cloudkit.com",
    "*.icloud-content.com",
    "*.cdn-apple.com",
];

/// What a phone does with a host: straight out, or through its capture port.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    Direct,
    Proxy,
}

enum Matcher {
    Host(String),
    /// A name with no dot, like `staging`.
    Plain,
    /// `shExpMatch`: `*` only.
    Glob(&'static str),
    /// An IPv4 literal in the network. Never a lookup: a name is not matched by address.
    Net(Ipv4Addr, u8),
    /// An IPv6 literal: link-local (`fe80::/10`) or unique-local (`fc00::/7`).
    V6(V6Range),
}

#[derive(Clone, Copy)]
enum V6Range {
    LinkLocal,
    UniqueLocal,
}

/// The one rule table, first match wins; a host no rule names goes through the proxy. `route_for`
/// reads it and `pac_for` writes it as JavaScript, so the tests of one are the other's.
fn rules(mac_host: &str, private_through_proxy: bool) -> Vec<(Matcher, Route)> {
    let private = if private_through_proxy {
        Route::Proxy
    } else {
        Route::Direct
    };
    let mut rules = vec![
        // The Mac mini itself: its dashboard, the PAC server, and never a loop through the proxy.
        (Matcher::Host(mac_host.to_ascii_lowercase()), Route::Direct),
        (Matcher::Host("localhost".into()), Route::Direct),
        (Matcher::Host("::1".into()), Route::Direct),
        (Matcher::Net(Ipv4Addr::new(127, 0, 0, 0), 8), Route::Direct),
        (
            Matcher::Net(Ipv4Addr::new(169, 254, 0, 0), 16),
            Route::Direct,
        ),
        (Matcher::V6(V6Range::LinkLocal), Route::Direct),
    ];
    rules.extend(
        APPLE_HOSTS
            .iter()
            .map(|glob| (Matcher::Glob(glob), Route::Direct)),
    );
    rules.extend([
        (Matcher::Plain, private),
        (Matcher::Glob("*.local"), private),
        (Matcher::Net(Ipv4Addr::new(10, 0, 0, 0), 8), private),
        (Matcher::Net(Ipv4Addr::new(172, 16, 0, 0), 12), private),
        (Matcher::Net(Ipv4Addr::new(192, 168, 0, 0), 16), private),
        (Matcher::Net(Ipv4Addr::new(100, 64, 0, 0), 10), private),
        (Matcher::V6(V6Range::UniqueLocal), private),
    ]);
    rules
}

fn glob_matches(pattern: &str, text: &str) -> bool {
    match pattern.split_once('*') {
        None => pattern == text,
        Some((head, tail)) => {
            text.starts_with(head)
                && (0..=text.len() - head.len()).any(|i| {
                    text.is_char_boundary(head.len() + i)
                        && glob_matches(tail, &text[head.len() + i..])
                })
        }
    }
}

impl Matcher {
    fn matches(&self, host: &str) -> bool {
        match self {
            Matcher::Host(name) => host == name,
            Matcher::Plain => !host.contains('.') && !host.contains(':'),
            Matcher::Glob(pattern) => glob_matches(pattern, host),
            Matcher::Net(base, bits) => host.parse::<Ipv4Addr>().is_ok_and(|ip| {
                let mask = u32::MAX.checked_shl(32 - u32::from(*bits)).unwrap_or(0);
                u32::from(ip) & mask == u32::from(*base)
            }),
            Matcher::V6(range) => host.parse::<Ipv6Addr>().is_ok_and(|ip| {
                let first = ip.segments()[0];
                match range {
                    V6Range::LinkLocal => first & 0xffc0 == 0xfe80,
                    V6Range::UniqueLocal => first & 0xfe00 == 0xfc00,
                }
            }),
        }
    }

    fn javascript(&self) -> String {
        match self {
            Matcher::Host(name) => format!("host === {}", js_string(name)),
            // isPlainHostName is true of every IPv6 literal, which has no dot.
            Matcher::Plain => "(isPlainHostName(host) && host.indexOf(\":\") < 0)".to_string(),
            Matcher::Glob(pattern) => format!("shExpMatch(host, {})", js_string(pattern)),
            // Canonical text only (what a URL parser hands the PAC): fe80..febf, fc00..fdff.
            Matcher::V6(V6Range::LinkLocal) => "/^fe[89ab][0-9a-f]:/.test(host)".to_string(),
            Matcher::V6(V6Range::UniqueLocal) => "/^f[cd][0-9a-f]{2}:/.test(host)".to_string(),
            Matcher::Net(base, bits) => {
                let mask = Ipv4Addr::from(u32::MAX.checked_shl(32 - u32::from(*bits)).unwrap_or(0));
                // `isInNet` resolves a name; only an address literal may reach it.
                format!("(isAddress && isInNet(host, \"{base}\", \"{mask}\"))")
            }
        }
    }
}

fn js_string(text: &str) -> String {
    serde_json::to_string(text).expect("a string is JSON")
}

/// The PAC file's own first step, so `route_for` and the JavaScript see the same text: lower
/// case, no IPv6 brackets, no trailing dot (`staging.` is `staging`).
fn normalised(host: &str) -> String {
    let host = host.to_ascii_lowercase();
    let host = host.trim_matches(|c| c == '[' || c == ']');
    host.strip_suffix('.').unwrap_or(host).to_string()
}

/// How a phone treats `host`.
pub fn route_for(host: &str, mac_host: &str, private_through_proxy: bool) -> Route {
    let host = normalised(host);
    rules(mac_host, private_through_proxy)
        .into_iter()
        .find(|(matcher, _)| matcher.matches(&host))
        .map_or(Route::Proxy, |(_, route)| route)
}

/// The PAC file for a phone whose capture port is `port` on `proxy_host` (this machine's name as
/// the phone knows it). Every proxy answer ends `; DIRECT`, so a phone stays online when the Node
/// is down. No `dnsResolve`: it blocks iOS's networking on a slow resolver.
pub fn pac_for(proxy_host: &str, port: u16, private_through_proxy: bool) -> String {
    let host = if proxy_host.contains(':') && !proxy_host.starts_with('[') {
        format!("[{proxy_host}]")
    } else {
        proxy_host.to_string()
    };
    let proxy = js_string(&format!("PROXY {host}:{port}; DIRECT"));
    let mut out = String::from("function FindProxyForURL(url, host) {\n");
    out.push_str(
        "  host = host.toLowerCase().replace(/^\\[|\\]$/g, \"\").replace(/\\.$/, \"\");\n",
    );
    out.push_str("  var isAddress = /^[0-9]{1,3}(\\.[0-9]{1,3}){3}$/.test(host);\n");
    for (matcher, route) in rules(proxy_host, private_through_proxy) {
        let answer = match route {
            Route::Direct => "\"DIRECT\"".to_string(),
            Route::Proxy => proxy.clone(),
        };
        out.push_str(&format!(
            "  if ({}) return {answer};\n",
            matcher.javascript()
        ));
    }
    out.push_str(&format!("  return {proxy};\n}}\n"));
    out
}

/// This machine's interface addresses (`if-addrs`, a `getifaddrs` wrapper). A captured phone may
/// not reach any of them through its proxy; read per connection since DHCP and Wi-Fi change them.
/// An error is the caller's to refuse on: an empty list would let every address through.
pub fn own_addresses() -> std::io::Result<Vec<IpAddr>> {
    match if_addrs::get_if_addrs() {
        Ok(ifaces) => Ok(ifaces.into_iter().map(|i| i.ip()).collect()),
        Err(e) => {
            static WARNED: std::sync::atomic::AtomicBool =
                std::sync::atomic::AtomicBool::new(false);
            if !WARNED.swap(true, std::sync::atomic::Ordering::Relaxed) {
                tracing::warn!("iOS capture: cannot read this machine's addresses: {e}");
            }
            Err(e)
        }
    }
}

/// The name phones reach this machine by: its Bonjour name, `<LocalHostName>.local` (macOS
/// `scutil --get LocalHostName`), else its host name. A DHCP address would change under a phone
/// whose Wi-Fi proxy is set once.
pub fn proxy_host() -> Option<String> {
    let run = |program: &str, args: &[&str]| {
        std::process::Command::new(program)
            .args(args)
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
    };
    let local = if cfg!(target_os = "macos") {
        run("scutil", &["--get", "LocalHostName"])
    } else {
        None
    };
    proxy_host_from(local.as_deref(), run("hostname", &[]).as_deref())
}

/// `<local>.local`; else the host name, with `.local` added to a bare one (a dotted name is left
/// for DNS to resolve).
pub fn proxy_host_from(local_host_name: Option<&str>, hostname: Option<&str>) -> Option<String> {
    if let Some(local) = local_host_name.map(str::trim).filter(|n| !n.is_empty()) {
        return Some(format!("{local}.local"));
    }
    let name = hostname.map(str::trim)?.trim_end_matches('.');
    if name.is_empty() {
        None
    } else if name.contains('.') {
        Some(name.to_string())
    } else {
        Some(format!("{name}.local"))
    }
}

// ── PAC server ──────────────────────────────────────────────────────────────────────────────────

const PAC_READ_LIMIT: usize = 8 * 1024;
const PAC_READ_TIMEOUT: StdDuration = StdDuration::from_secs(5);

/// Serve `/ios/<udid>.pac` on `bind:pac_port` for the phones in `allow`.
pub fn serve_pac(
    config: Arc<IosProxyConfig>,
    registry: Arc<Mutex<Registry>>,
    proxy_host: String,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let addr = SocketAddr::new(config.bind, config.pac_port);
        match TcpListener::bind(addr).await {
            Ok(listener) => serve_pac_on(listener, config, registry, proxy_host).await,
            Err(e) => tracing::error!("iOS capture: PAC server cannot listen on {addr}: {e}"),
        }
    })
}

pub async fn serve_pac_on(
    listener: TcpListener,
    config: Arc<IosProxyConfig>,
    registry: Arc<Mutex<Registry>>,
    proxy_host: String,
) {
    while let Ok((stream, peer)) = listener.accept().await {
        let ip = peer.ip().to_canonical();
        // Closed without a word: a stranger learns nothing, not even that this is a PAC server.
        if !config.allow.iter().any(|net| net.contains(&ip)) {
            continue;
        }
        let (config, registry, proxy_host) = (config.clone(), registry.clone(), proxy_host.clone());
        tokio::spawn(async move {
            let _ = tokio::time::timeout(
                PAC_READ_TIMEOUT,
                answer_pac(stream, ip, &config, &registry, &proxy_host),
            )
            .await;
        });
    }
}

async fn answer_pac(
    mut stream: TcpStream,
    from: IpAddr,
    config: &IosProxyConfig,
    registry: &Mutex<Registry>,
    proxy_host: &str,
) -> std::io::Result<()> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = stream.read(&mut chunk).await?;
        if n == 0 || buf.len() + n > PAC_READ_LIMIT {
            return Ok(());
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let head = String::from_utf8_lossy(&buf);
    let mut line = head.lines().next().unwrap_or("").split(' ');
    let (method, target) = (line.next().unwrap_or(""), line.next().unwrap_or(""));
    let path = target.split('?').next().unwrap_or("");
    let (status, body) = if method != "GET" && method != "HEAD" {
        ("405 Method Not Allowed", String::new())
    } else {
        let udid = path
            .strip_prefix("/ios/")
            .and_then(|rest| rest.strip_suffix(".pac"));
        // Only a GET proves the phone's Wi-Fi proxy is set; a HEAD from anything is a probe.
        let record = method == "GET";
        match udid.and_then(|udid| pac_reply(udid, from, config, registry, proxy_host, record)) {
            Some(pac) => ("200 OK", pac),
            None => ("404 Not Found", String::new()),
        }
    };
    let reply = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/x-ns-proxy-autoconfig\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{}",
        body.len(),
        if method == "HEAD" { "" } else { &body }
    );
    stream.write_all(reply.as_bytes()).await?;
    stream.shutdown().await
}

/// The PAC for a known phone, with the fetch recorded: that is the proof its Wi-Fi proxy is set.
fn pac_reply(
    udid: &str,
    from: IpAddr,
    config: &IosProxyConfig,
    registry: &Mutex<Registry>,
    proxy_host: &str,
    record: bool,
) -> Option<String> {
    let mut registry = registry.lock().ok()?;
    let port = registry.phone(udid)?.port;
    if record {
        registry.pac_served(udid, from, Utc::now());
        if let Err(e) = registry.save() {
            tracing::warn!("iOS capture: cannot save the phone record: {e:#}");
        }
    }
    Some(pac_for(proxy_host, port, config.allow_private))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_proxy_host_is_the_bonjour_name_else_the_host_name() {
        let host = proxy_host_from;
        assert_eq!(
            host(Some("Lab-Mac\n"), Some("x")).as_deref(),
            Some("Lab-Mac.local")
        );
        assert_eq!(
            host(Some(" "), Some("lab-mac\n")).as_deref(),
            Some("lab-mac.local")
        );
        assert_eq!(
            host(None, Some("Lab-Mac.local")).as_deref(),
            Some("Lab-Mac.local")
        );
        assert_eq!(
            host(None, Some("node1.lab.example.")).as_deref(),
            Some("node1.lab.example")
        );
        assert_eq!(host(None, Some("")), None);
        assert_eq!(host(None, None), None);
    }
    use std::collections::HashMap;
    use std::net::SocketAddr;
    use std::sync::{Arc, Mutex};

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |k| map.get(k).cloned()
    }

    fn now() -> DateTime<Utc> {
        "2026-12-13T12:00:00Z".parse().unwrap()
    }

    #[test]
    fn parse_config_is_off_without_bind() {
        assert_eq!(parse_config(env(&[])).unwrap(), None);
    }

    #[test]
    fn parse_config_needs_allow_with_bind() {
        let result = parse_config(env(&[("XENON_IOS_CAPTURE_BIND", "192.168.1.10")]));
        assert!(result.is_err());
    }

    #[test]
    fn parse_config_defaults() {
        let config = parse_config(env(&[
            ("XENON_IOS_CAPTURE_BIND", "192.168.1.10"),
            ("XENON_IOS_CAPTURE_ALLOW", "192.168.1.0/24"),
        ]))
        .unwrap()
        .unwrap();
        assert_eq!(config.ports, 19100..=19199);
        assert_eq!(config.pac_port, 19099);
        assert!(config.allow_private);
        assert_eq!(
            config.allow,
            vec!["192.168.1.0/24".parse::<IpNet>().unwrap()]
        );

        let config = parse_config(env(&[
            ("XENON_IOS_CAPTURE_BIND", "192.168.1.10"),
            ("XENON_IOS_CAPTURE_ALLOW", "192.168.1.0/24"),
            ("XENON_IOS_CAPTURE_PRIVATE", "0"),
        ]))
        .unwrap()
        .unwrap();
        assert!(!config.allow_private);
    }

    #[test]
    fn parse_config_refuses_a_bad_range_or_overlapping_pac_port() {
        let base = [
            ("XENON_IOS_CAPTURE_BIND", "192.168.1.10"),
            ("XENON_IOS_CAPTURE_ALLOW", "192.168.1.0/24"),
        ];
        for ports in ["19200-19100", "nope", "0-5", "19100"] {
            let mut pairs = base.to_vec();
            pairs.push(("XENON_IOS_CAPTURE_PORTS", ports));
            assert!(parse_config(env(&pairs)).is_err(), "{ports}");
        }
        let mut pairs = base.to_vec();
        pairs.push(("XENON_IOS_CAPTURE_PORTS", "19000-19200"));
        assert!(parse_config(env(&pairs)).is_err());
    }

    #[test]
    fn parse_config_takes_a_single_address_in_allow() {
        let config = parse_config(env(&[
            ("XENON_IOS_CAPTURE_BIND", "192.168.1.10"),
            ("XENON_IOS_CAPTURE_ALLOW", "10.0.0.5, 192.168.1.0/24"),
        ]))
        .unwrap()
        .unwrap();
        assert_eq!(config.allow.len(), 2);
        assert!(config.allow[0].contains(&"10.0.0.5".parse::<IpAddr>().unwrap()));
    }

    #[test]
    fn ports_are_stable_and_unique() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        let mut registry = Registry::load(&path).unwrap();
        let a = registry.port_for("a").unwrap();
        assert_eq!(registry.port_for("a").unwrap(), a);
        let b = registry.port_for("b").unwrap();
        assert_ne!(a, b);
        registry.save().unwrap();

        let mut loaded = Registry::load(&path).unwrap();
        assert_eq!(loaded.port_for("a").unwrap(), a);
        assert_eq!(loaded.port_for("b").unwrap(), b);
    }

    #[test]
    fn a_range_of_two_ports_serves_two_phones_only() {
        let dir = tempfile::tempdir().unwrap();
        let mut registry = Registry::load(&dir.path().join("r.json"))
            .unwrap()
            .with_ports(20000..=20001);
        assert_ne!(
            registry.port_for("a").unwrap(),
            registry.port_for("b").unwrap()
        );
        assert!(registry.port_for("c").is_err());
    }

    #[test]
    fn set_up_needs_pac_and_matching_ca() {
        let dir = tempfile::tempdir().unwrap();
        let mut registry = Registry::load(&dir.path().join("r.json")).unwrap();
        registry.reset("u", "x");
        assert!(!registry.is_set_up("u", "x"));
        registry.pac_served("u", "192.168.1.50".parse().unwrap(), now());
        assert!(registry.is_set_up("u", "x"));
        assert!(!registry.is_set_up("u", "y"));
        assert_eq!(
            registry.phone("u").unwrap().pac_addr,
            Some("192.168.1.50".parse().unwrap())
        );
    }

    #[test]
    fn reset_keeps_the_port_and_clears_the_proof() {
        let dir = tempfile::tempdir().unwrap();
        let mut registry = Registry::load(&dir.path().join("r.json")).unwrap();
        registry.reset("u", "x");
        let port = registry.port_for("u").unwrap();
        registry.pac_served("u", "192.168.1.50".parse().unwrap(), now());
        registry.reset("u", "y");
        assert_eq!(registry.port_for("u").unwrap(), port);
        assert_eq!(registry.phone("u").unwrap().pac_addr, None);
        assert!(!registry.is_set_up("u", "y"));
    }

    #[test]
    fn prune_drops_unserved_for_30_days() {
        let dir = tempfile::tempdir().unwrap();
        let mut registry = Registry::load(&dir.path().join("r.json")).unwrap();
        for (udid, days) in [("old", 31), ("recent", 29)] {
            registry.reset(udid, "x");
            registry.pac_served(
                udid,
                "192.168.1.50".parse().unwrap(),
                now() - Duration::days(days),
            );
        }
        registry.prune(now());
        assert!(registry.phone("old").is_none());
        assert!(registry.phone("recent").is_some());
    }

    #[cfg(unix)]
    #[test]
    fn registry_file_is_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        let mut registry = Registry::load(&path).unwrap();
        registry.port_for("a").unwrap();
        registry.save().unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    // ── PAC rules and server ───────────────────────────────────────────────────────────────────

    const MAC: &str = "mac.local";

    #[test]
    fn pac_sends_apple_direct() {
        for host in [
            "gateway.icloud.com",
            "www.apple.com",
            "a1.mzstatic.com",
            "17.push.apple.com",
            "p01-ckdatabase.apple-cloudkit.com",
            "x.icloud-content.com",
            "a.cdn-apple.com",
        ] {
            assert_eq!(route_for(host, MAC, true), Route::Direct, "{host}");
        }
        assert_eq!(route_for("example.com", MAC, true), Route::Proxy);
    }

    #[test]
    fn pac_sends_private_through_proxy_when_allowed() {
        for host in [
            "10.0.0.5",
            "staging",
            "build.local",
            "172.16.3.1",
            "192.168.0.9",
            "100.64.1.1",
        ] {
            assert_eq!(route_for(host, MAC, true), Route::Proxy, "{host}");
            assert_eq!(route_for(host, MAC, false), Route::Direct, "{host}");
        }
        assert_eq!(route_for("172.32.0.1", MAC, false), Route::Proxy);
    }

    #[test]
    fn pac_keeps_the_mac_mini_direct() {
        for host in ["mac.local", "MAC.local", "localhost", "127.0.0.1"] {
            assert_eq!(route_for(host, MAC, true), Route::Direct, "{host}");
        }
        assert_eq!(route_for("192.168.1.2", "192.168.1.2", true), Route::Direct);
    }

    #[test]
    fn pac_keeps_link_local_direct_and_private_v6_follows_the_switch() {
        for host in ["169.254.1.1", "fe80::1", "febf::1", "[fe80::1]"] {
            assert_eq!(route_for(host, MAC, true), Route::Direct, "{host}");
        }
        for host in ["fd12::1", "fc00::1", "[fd12::1]"] {
            assert_eq!(route_for(host, MAC, true), Route::Proxy, "{host}");
            assert_eq!(route_for(host, MAC, false), Route::Direct, "{host}");
        }
        assert_eq!(route_for("2606:4700::1111", MAC, false), Route::Proxy);
        assert_eq!(route_for("fec0::1", MAC, true), Route::Proxy);
    }

    #[test]
    fn a_trailing_dot_is_the_same_host() {
        assert_eq!(route_for("gateway.icloud.com.", MAC, true), Route::Direct);
        assert_eq!(route_for("staging.", MAC, false), Route::Direct);
        assert_eq!(route_for("MAC.local.", MAC, true), Route::Direct);
    }

    /// The generated JavaScript, run by node with stand-ins for the PAC built-ins, must answer as
    /// `route_for` does. Skipped when `node` is not installed (it is on CI's Hub jobs, not
    /// necessarily on a Node-only runner).
    #[test]
    fn the_pac_javascript_agrees_with_route_for() {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let hosts = [
            "gateway.icloud.com",
            "gateway.icloud.com.",
            "www.apple.com",
            "example.com",
            "apple.com",
            "10.0.0.5",
            "172.16.3.1",
            "172.32.0.1",
            "192.168.0.9",
            "100.64.1.1",
            "100.128.0.1",
            "staging",
            "staging.",
            "build.local",
            "MAC.local",
            "mac.local.",
            "localhost",
            "127.0.0.1",
            "127.0.0.2",
            "169.254.1.1",
            "8.8.8.8",
            "::1",
            "[::1]",
            "fe80::1",
            "[fe80::1]",
            "fd12::1",
            "fc00::1",
            "fec0::1",
            "2606:4700::1111",
            "[2606:4700::1111]",
        ];
        let script = r#"
const fs = require('fs');
const { pac, hosts } = JSON.parse(fs.readFileSync(0, 'utf8'));
const isPlainHostName = (h) => !h.includes('.');
const shExpMatch = (h, p) => new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$').test(h);
const n = (x) => x.split('.').reduce((a, v) => a * 256 + Number(v), 0);
const isInNet = (h, b, m) => ((n(h) & n(m)) >>> 0) === ((n(b) & n(m)) >>> 0);
const f = new Function('isPlainHostName', 'shExpMatch', 'isInNet', pac + '; return FindProxyForURL;')(isPlainHostName, shExpMatch, isInNet);
console.log(JSON.stringify(hosts.map((h) => f('http://x/', h))));
"#;
        for private in [true, false] {
            let pac = pac_for(MAC, 19100, private);
            let input = serde_json::json!({ "pac": pac, "hosts": hosts }).to_string();
            let child = Command::new("node")
                .arg("-e")
                .arg(script)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn();
            let Ok(mut child) = child else {
                eprintln!("node is not installed: PAC parity test skipped");
                return;
            };
            child
                .stdin
                .take()
                .unwrap()
                .write_all(input.as_bytes())
                .unwrap();
            let out = child.wait_with_output().unwrap();
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            let answers: Vec<String> = serde_json::from_slice(&out.stdout).unwrap();
            for (host, answer) in hosts.iter().zip(answers) {
                let expected = match route_for(host, MAC, private) {
                    Route::Direct => "DIRECT".to_string(),
                    Route::Proxy => "PROXY mac.local:19100; DIRECT".to_string(),
                };
                assert_eq!(
                    answer, expected,
                    "{host} (private through proxy: {private})"
                );
            }
        }
    }

    #[test]
    fn pac_text_is_valid_javascript_shape() {
        let pac = pac_for(MAC, 19100, true);
        assert!(pac.contains("function FindProxyForURL(url, host)"));
        assert!(!pac.contains("dnsResolve"));
        let returns: Vec<&str> = pac.lines().filter(|l| l.contains("return ")).collect();
        assert!(returns.len() >= 3);
        for line in returns {
            if line.contains("PROXY") {
                assert!(line.contains("PROXY mac.local:19100; DIRECT\""), "{line}");
            } else {
                assert!(line.contains("\"DIRECT\""), "{line}");
            }
        }
        let closed = pac_for(MAC, 19100, false);
        assert!(
            closed.matches("return \"DIRECT\"").count() > pac.matches("return \"DIRECT\"").count()
        );
    }

    async fn pac_server(allow: &str) -> (SocketAddr, Arc<Mutex<Registry>>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let mut registry = Registry::load(&dir.path().join("n.ios-proxy.json")).unwrap();
        registry.reset("UDID1", "ca");
        let registry = Arc::new(Mutex::new(registry));
        let config = Arc::new(IosProxyConfig {
            bind: "127.0.0.1".parse().unwrap(),
            allow: vec![allow.parse().unwrap()],
            ports: 19100..=19199,
            pac_port: 0,
            allow_private: true,
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(serve_pac_on(
            listener,
            config,
            registry.clone(),
            MAC.to_string(),
        ));
        (addr, registry, dir)
    }

    async fn get(addr: SocketAddr, path: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
        s.write_all(format!("GET {path} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out).await;
        out
    }

    #[tokio::test]
    async fn pac_server_records_the_fetcher() {
        let (addr, registry, _dir) = pac_server("127.0.0.0/8").await;
        let reply = get(addr, "/ios/UDID1.pac").await;
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
        assert!(reply.contains("application/x-ns-proxy-autoconfig"));
        assert!(reply.contains("PROXY mac.local:19100; DIRECT"));
        let guard = registry.lock().unwrap();
        let phone = guard.phone("UDID1").unwrap();
        assert!(phone.pac_seen_at.is_some());
        assert_eq!(phone.pac_addr, Some("127.0.0.1".parse().unwrap()));
        assert!(guard.is_set_up("UDID1", "ca"));
        drop(guard);
        // Saved: a new load sees the fetch.
        let path = registry.lock().unwrap().path.clone();
        assert!(Registry::load(&path).unwrap().is_set_up("UDID1", "ca"));
    }

    #[tokio::test]
    async fn pac_server_refuses_outside_allow() {
        let (addr, registry, _dir) = pac_server("10.0.0.0/8").await;
        let reply = get(addr, "/ios/UDID1.pac").await;
        assert!(reply.is_empty(), "{reply}");
        assert!(registry
            .lock()
            .unwrap()
            .phone("UDID1")
            .unwrap()
            .pac_seen_at
            .is_none());
    }

    #[tokio::test]
    async fn pac_server_404s_unknown_udid() {
        let (addr, _registry, _dir) = pac_server("127.0.0.0/8").await;
        assert!(get(addr, "/ios/NOPE.pac").await.starts_with("HTTP/1.1 404"));
        assert!(get(addr, "/elsewhere").await.starts_with("HTTP/1.1 404"));
    }

    #[tokio::test]
    async fn a_head_request_does_not_count_as_the_phone_fetching_its_pac() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (addr, registry, _dir) = pac_server("127.0.0.0/8").await;
        let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
        s.write_all(b"HEAD /ios/UDID1.pac HTTP/1.1\r\nHost: x\r\n\r\n")
            .await
            .unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out).await;
        assert!(out.starts_with("HTTP/1.1 200"), "{out}");
        assert!(registry
            .lock()
            .unwrap()
            .phone("UDID1")
            .unwrap()
            .pac_seen_at
            .is_none());
    }

    #[test]
    fn own_addresses_include_loopback() {
        assert!(own_addresses()
            .unwrap()
            .contains(&"127.0.0.1".parse().unwrap()));
    }
}
