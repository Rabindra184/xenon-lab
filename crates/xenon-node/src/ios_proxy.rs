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
/// How often a phone's use of its port is written down: often enough for the 30 days, rarely
/// enough that a busy phone does not rewrite the record all day.
const USE_STAMP_EVERY_MINUTES: i64 = 60;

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
        allow_private: match get("XENON_IOS_CAPTURE_PRIVATE") {
            Some(value) => parse_switch(&value).with_context(|| {
                format!("XENON_IOS_CAPTURE_PRIVATE must be on or off (1/0, true/false, yes/no), not {value:?}")
            })?,
            None => true,
        },
    }))
}

/// A switch in words or digits. Anything else is refused: a typo must not open private
/// addresses, nor quietly close them.
fn parse_switch(value: &str) -> Option<bool> {
    match value.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "on" | "yes" => Some(true),
        "0" | "false" | "off" | "no" => Some(false),
        _ => None,
    }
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

/// The hex SHA-256 of the capture CA's public key: what a phone was set up to trust. A new CA (the
/// key file was lost) makes every phone's trust stale. Not the certificate's: it is signed afresh
/// at every start, while a phone trusts the same subject and key.
pub fn ca_sha256(ca: &CaptureCa) -> String {
    hex(&Sha256::digest(ca.public_key_der()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 128 random bits as hex: safe in a URL path as it is.
fn new_token() -> String {
    let mut bytes = [0u8; 16];
    rustls::crypto::ring::default_provider()
        .secure_random
        .fill(&mut bytes)
        .expect("the system's random source works");
    hex(&bytes)
}

/// Whether `given` is the phone's token: never when it has none, and in time independent of
/// where they differ.
fn token_matches(stored: &str, given: &str) -> bool {
    !stored.is_empty()
        && stored.len() == given.len()
        && stored
            .bytes()
            .zip(given.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

/// The phone's PAC URL. Its token is a secret: printed once by the setup, never logged.
pub fn pac_url(proxy_host: &str, pac_port: u16, udid: &str, token: &str) -> String {
    format!("http://{proxy_host}:{pac_port}/ios/{udid}/{token}.pac")
}

/// What one phone has been set up with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PhoneSetup {
    pub port: u16,
    /// The CA the phone was last set up to trust.
    pub ca_sha256: String,
    /// When the setup command last ran for the phone. The setup command and the Node write the
    /// record from two processes; the newer setup wins.
    #[serde(default)]
    pub reset_at: Option<DateTime<Utc>>,
    /// When the phone last fetched its PAC file: proof its Wi-Fi proxy is set.
    pub pac_seen_at: Option<DateTime<Utc>>,
    /// Where that fetch came from. Without one, no address may use the phone's port.
    pub pac_addr: Option<IpAddr>,
    /// When the phone last used its port (stamped at most hourly): a phone that keeps its Wi-Fi
    /// for months fetches its PAC file rarely, and is still in use.
    #[serde(default)]
    pub used_at: Option<DateTime<Utc>>,
    /// The secret in the phone's PAC URL, made by each setup: only the phone that was set up
    /// knows it, so another host on the lab's network cannot fetch the PAC file and take the
    /// phone's port. Empty until a setup: no PAC URL works then.
    #[serde(default)]
    pub token: String,
}

impl PhoneSetup {
    /// One record from the Node's copy and the file's: the newer setup, with the newer PAC fetch
    /// as long as it came after that setup (one before it is proof of the setup undone).
    fn merged(mine: &PhoneSetup, theirs: &PhoneSetup) -> PhoneSetup {
        let (mut winner, loser) = if theirs.reset_at > mine.reset_at {
            (theirs.clone(), mine)
        } else {
            (mine.clone(), theirs)
        };
        let after_setup = match (loser.pac_seen_at, winner.reset_at) {
            (Some(seen), Some(reset)) => seen >= reset,
            _ => true,
        };
        if loser.pac_seen_at > winner.pac_seen_at && after_setup {
            winner.pac_seen_at = loser.pac_seen_at;
            winner.pac_addr = loser.pac_addr;
        }
        let used_after_setup = match (loser.used_at, winner.reset_at) {
            (Some(used), Some(reset)) => used >= reset,
            _ => true,
        };
        if loser.used_at > winner.used_at && used_after_setup {
            winner.used_at = loser.used_at;
        }
        winner
    }
}

/// Which version of the file this copy last read or wrote. A rename makes a new inode, so a write
/// within the clock's resolution is still seen.
#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    modified: Option<std::time::SystemTime>,
    len: u64,
    inode: u64,
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    #[cfg(unix)]
    let inode = std::os::unix::fs::MetadataExt::ino(&meta);
    #[cfg(not(unix))]
    let inode = 0;
    Some(FileStamp {
        modified: meta.modified().ok(),
        len: meta.len(),
        inode,
    })
}

/// Held while the file is read and rewritten, by the Node and the setup command alike. A file of
/// its own: the record itself is replaced by a rename, which would leave a lock on the old one.
pub(crate) fn lock_file(path: &Path) -> Result<std::fs::File> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    let lock_path = path.with_extension("json.lock");
    let mut options = std::fs::OpenOptions::new();
    options.create(true).truncate(false).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options
        .open(&lock_path)
        .with_context(|| format!("opening {}", lock_path.display()))?;
    file.lock()
        .with_context(|| format!("locking {}", lock_path.display()))?;
    Ok(file)
}

/// The phones in the file; none when it is missing. A file that does not parse is replaced at
/// the next write rather than stopping every write after it.
fn read_phones(path: &Path) -> Result<BTreeMap<String, PhoneSetup>> {
    match std::fs::read(path) {
        Ok(bytes) => match serde_json::from_slice::<Registry>(&bytes) {
            Ok(registry) => Ok(registry.phones),
            Err(e) => {
                tracing::warn!(
                    "iOS capture: {} is unreadable, rewriting it: {e}",
                    path.display()
                );
                Ok(BTreeMap::new())
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
    }
}

/// Per-phone ports and setup, persisted at `<state>.ios-proxy.json` (0600). Written by the running
/// Node and by `xenon-node ios-capture-setup`: every write merges with the file under a lock.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Registry {
    #[serde(skip)]
    path: PathBuf,
    /// Set from the configuration; not persisted, so changing the range moves ports on next use.
    #[serde(skip, default = "default_ports")]
    ports: RangeInclusive<u16>,
    phones: BTreeMap<String, PhoneSetup>,
    /// The file as this copy last read or wrote it.
    #[serde(skip)]
    seen: Option<FileStamp>,
    /// Pruned since the last write, with the setup they had: the file's copy of such a phone is
    /// dropped too, unless it was set up again since.
    #[serde(skip)]
    forgotten: BTreeMap<String, Option<DateTime<Utc>>>,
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
        let seen = file_stamp(path);
        let mut registry = match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice::<Registry>(&bytes)
                .with_context(|| format!("reading {}", path.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Registry {
                path: PathBuf::new(),
                ports: DEFAULT_PORTS,
                phones: BTreeMap::new(),
                seen: None,
                forgotten: BTreeMap::new(),
            },
            Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
        };
        registry.path = path.to_path_buf();
        registry.seen = seen;
        Ok(registry)
    }

    /// Where the record is kept.
    pub fn path(&self) -> &Path {
        &self.path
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
        // Moved (the range changed): the PAC fetch named the old port, so on the new one the
        // phone is not set up until it fetches again, and no address may use it before then.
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
            reset_at: None,
            pac_seen_at: None,
            pac_addr: None,
            used_at: None,
            token: String::new(),
        });
        if phone.port != port {
            phone.pac_seen_at = None;
            phone.pac_addr = None;
            phone.used_at = None;
        }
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
                    reset_at: Some(Utc::now()),
                    pac_seen_at: None,
                    pac_addr: None,
                    used_at: None,
                    token: new_token(),
                },
            );
        }
    }

    /// The setup command's write: `reset` against the file as it is now, under the lock, so the
    /// port it hands out is one no running Node has given another phone. Returns the new record.
    pub fn reset_on_disk(
        path: &Path,
        ports: RangeInclusive<u16>,
        udid: &str,
        ca_sha256: &str,
    ) -> Result<PhoneSetup> {
        let _lock = lock_file(path)?;
        let mut registry = Registry::load(path)?.with_ports(ports);
        registry.port_for(udid)?;
        registry.reset(udid, ca_sha256);
        registry.write()?;
        registry
            .phone(udid)
            .cloned()
            .context("the phone's record was not kept")
    }

    /// The phone used its port at `now`. Whether that is worth writing down: at most hourly, so
    /// the caller saves only then.
    pub fn note_used(&mut self, udid: &str, now: DateTime<Utc>) -> bool {
        let Some(phone) = self.phones.get_mut(udid) else {
            return false;
        };
        if phone
            .used_at
            .is_some_and(|used| now - used < Duration::minutes(USE_STAMP_EVERY_MINUTES))
        {
            return false;
        }
        phone.used_at = Some(now);
        true
    }

    /// The phone fetched its PAC file from `from`.
    pub fn pac_served(&mut self, udid: &str, from: IpAddr, now: DateTime<Utc>) {
        if let Some(phone) = self.phones.get_mut(udid) {
            phone.pac_seen_at = Some(now);
            phone.pac_addr = Some(from);
        }
    }

    /// Set up means it fetched its PAC file and was set up against this very CA, with a token.
    pub fn is_set_up(&self, udid: &str, ca_sha256: &str) -> bool {
        self.phones
            .get(udid)
            // A record with no token predates the token: its PAC URL no longer works, so it is
            // not set up until setup runs again.
            .is_some_and(|p| {
                p.pac_seen_at.is_some() && p.ca_sha256 == ca_sha256 && !p.token.is_empty()
            })
    }

    pub fn phone(&self, udid: &str) -> Option<&PhoneSetup> {
        self.phones.get(udid)
    }

    /// Every phone on record.
    pub fn udids(&self) -> Vec<String> {
        self.phones.keys().cloned().collect()
    }

    /// Forget phones neither seen fetching their PAC file nor using their port for 30 days.
    pub fn prune(&mut self, now: DateTime<Utc>) {
        let cutoff = now - Duration::days(UNSEEN_AFTER_DAYS);
        let forgotten = &mut self.forgotten;
        self.phones.retain(|udid, p| {
            let keep = p
                .pac_seen_at
                .max(p.used_at)
                .is_none_or(|seen| seen >= cutoff);
            if !keep {
                forgotten.insert(udid.clone(), p.reset_at);
            }
            keep
        });
    }

    /// Take in what another process wrote (the setup command, while this Node runs), when the
    /// file changed since this copy last read or wrote it. Whether this copy changed.
    pub fn reload_if_changed(&mut self) -> Result<bool> {
        if file_stamp(&self.path) == self.seen {
            return Ok(false);
        }
        let _lock = lock_file(&self.path)?;
        let phones = read_phones(&self.path)?;
        self.seen = file_stamp(&self.path);
        let before = self.phones.clone();
        self.merge(phones);
        Ok(self.phones != before)
    }

    /// Write atomically, readable only by this user, merged with what the file holds now: a
    /// setup written since this copy was read is kept, and this copy takes it in.
    pub fn save(&mut self) -> Result<()> {
        let _lock = lock_file(&self.path)?;
        let phones = read_phones(&self.path)?;
        self.merge(phones);
        self.write()?;
        self.forgotten.clear();
        Ok(())
    }

    fn merge(&mut self, theirs: BTreeMap<String, PhoneSetup>) {
        for (udid, phone) in theirs {
            if self
                .forgotten
                .get(&udid)
                .is_some_and(|reset_at| phone.reset_at <= *reset_at)
            {
                continue;
            }
            match self.phones.get_mut(&udid) {
                Some(mine) => *mine = PhoneSetup::merged(mine, &phone),
                None => {
                    self.phones.insert(udid, phone);
                }
            }
        }
        self.one_phone_per_port();
    }

    /// Two copies that each gave a port away unseen (a write that failed) may name one port twice:
    /// the newer setup keeps it and the other phone moves.
    fn one_phone_per_port(&mut self) {
        let mut claims: Vec<(Option<DateTime<Utc>>, String, u16)> = self
            .phones
            .iter()
            .map(|(udid, p)| (p.reset_at, udid.clone(), p.port))
            .collect();
        claims.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        let mut taken = std::collections::BTreeSet::new();
        let mut moved = Vec::new();
        for (_, udid, port) in claims {
            if !taken.insert(port) {
                moved.push(udid);
            }
        }
        for udid in moved {
            // Out of the range, so `port_for` gives it a free one.
            // Its PAC fetch named the old port: on the new one it is not set up until it fetches
            // again, and no address may use it before then.
            if let Some(phone) = self.phones.get_mut(&udid) {
                phone.port = 0;
                phone.pac_seen_at = None;
                phone.pac_addr = None;
                phone.used_at = None;
            }
            if let Err(e) = self.port_for(&udid) {
                tracing::warn!(udid, "iOS capture: the phone lost its port: {e:#}");
                self.phones.remove(&udid);
            }
        }
    }

    /// Replace the file with this copy; the caller holds the lock.
    fn write(&mut self) -> Result<()> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        }
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(&*self)?)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        }
        std::fs::rename(&tmp, &self.path)
            .with_context(|| format!("writing {}", self.path.display()))?;
        self.seen = file_stamp(&self.path);
        Ok(())
    }
}

// ── What this Node offers ───────────────────────────────────────────────────────────────────────

/// Phones this Node captures now: set up against its CA, with its PAC server and their own port
/// serving. Kept by `ios_listener::serve`, read by the capabilities the Hub is sent.
static SET_UP: Mutex<std::collections::BTreeSet<String>> =
    Mutex::new(std::collections::BTreeSet::new());

/// Counts changes to `SET_UP` and `PRIVATE`, so the Hub connection re-sends the inventory.
static CHANGES: std::sync::LazyLock<tokio::sync::watch::Sender<u64>> =
    std::sync::LazyLock::new(|| tokio::sync::watch::channel(0).0);

/// Whether `udid` is offered for network capture.
pub fn is_set_up(udid: &str) -> bool {
    SET_UP.lock().unwrap().contains(udid)
}

/// Record whether `udid` is offered; a change is announced on [`changes`].
pub fn note_set_up(udid: &str, set_up: bool) {
    let changed = {
        let mut all = SET_UP.lock().unwrap();
        if set_up {
            all.insert(udid.to_string())
        } else {
            all.remove(udid)
        }
    };
    if changed {
        CHANGES.send_modify(|n| *n = n.wrapping_add(1));
    }
}

/// Whether private names and addresses reach the Node through the phones' proxies
/// (`XENON_IOS_CAPTURE_PRIVATE`), as `ios_listener::serve` was configured.
static PRIVATE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Held by tests that set or read [`PRIVATE`], which every test in the process shares.
#[cfg(test)]
pub(crate) static PRIVATE_FLAG_TEST: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Record whether the phones' proxies carry private names and addresses.
/// Must mirror the served `IosProxyConfig::allow_private`: `automation` checks a start against the
/// proxies' own config, the capabilities sent to the Hub read this flag.
pub fn note_private(on: bool) {
    let before = PRIVATE.swap(on, std::sync::atomic::Ordering::SeqCst);
    if before != on {
        CHANGES.send_modify(|n| *n = n.wrapping_add(1));
    }
}

/// Whether the PAC sends private names and addresses through the phone's proxy: only then can
/// a tunnel's staging hosts reach the Node.
pub fn private_through_proxy() -> bool {
    PRIVATE.load(std::sync::atomic::Ordering::SeqCst)
}

/// Changes whenever a phone becomes offered or stops being.
pub fn changes() -> tokio::sync::watch::Receiver<u64> {
    CHANGES.subscribe()
}

// ── Setup command ───────────────────────────────────────────────────────────────────────────────

/// Letters, digits and dashes: a udid names a file and a URL path.
pub fn valid_udid(udid: &str) -> bool {
    (1..=64).contains(&udid.len()) && udid.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// A UUID (RFC 4122 layout) fixed by the CA, so installing the profile again replaces it.
fn stable_uuid(ca_sha256: &str, role: &str) -> String {
    let digest = Sha256::digest(format!("xenon-capture-ca:{ca_sha256}:{role}"));
    let mut b = [0u8; 16];
    b.copy_from_slice(&digest[..16]);
    b[6] = (b[6] & 0x0f) | 0x50;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex(&b).to_ascii_uppercase();
    format!(
        "{}-{}-{}-{}-{}",
        &h[..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..]
    )
}

/// The capture CA as an iOS configuration profile: one certificate payload and nothing else (no
/// Wi-Fi, which would need the network's password in a file; no proxy, set by hand once).
pub fn mobileconfig(ca_der: &[u8], ca_sha256: &str, node_name: &str) -> String {
    use plist::{Dictionary, Value};
    // A reverse-DNS identifier: anything else in the Node's name becomes a dash.
    let node: String = node_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '.' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let identifier = format!("dev.xenon.capture-ca.{node}");
    let mut cert = Dictionary::new();
    cert.insert(
        "PayloadCertificateFileName".into(),
        "xenon-capture-ca.cer".into(),
    );
    cert.insert("PayloadContent".into(), Value::Data(ca_der.to_vec()));
    cert.insert("PayloadDisplayName".into(), "Xenon capture CA".into());
    cert.insert(
        "PayloadIdentifier".into(),
        format!("{identifier}.certificate").into(),
    );
    cert.insert("PayloadType".into(), "com.apple.security.root".into());
    cert.insert(
        "PayloadUUID".into(),
        stable_uuid(ca_sha256, "certificate").into(),
    );
    cert.insert("PayloadVersion".into(), 1.into());
    let mut profile = Dictionary::new();
    profile.insert(
        "PayloadContent".into(),
        Value::Array(vec![Value::Dictionary(cert)]),
    );
    profile.insert(
        "PayloadDescription".into(),
        format!(
            "Lets the Xenon Node {node_name} read the HTTPS traffic of test sessions that ask for network capture."
        )
        .into(),
    );
    profile.insert(
        "PayloadDisplayName".into(),
        format!("Xenon capture CA ({node_name})").into(),
    );
    profile.insert("PayloadIdentifier".into(), identifier.into());
    profile.insert("PayloadRemovalDisallowed".into(), false.into());
    profile.insert("PayloadType".into(), "Configuration".into());
    profile.insert(
        "PayloadUUID".into(),
        stable_uuid(ca_sha256, "profile").into(),
    );
    profile.insert("PayloadVersion".into(), 1.into());
    let mut out = Vec::new();
    Value::Dictionary(profile)
        .to_writer_xml(&mut out)
        .expect("a plist of strings and data writes");
    String::from_utf8(out).expect("XML plist is UTF-8")
}

/// The setup command works on the running Node's own files, or refuses: another state path would
/// mint a CA no phone's Node uses, and files made by another user (root) the Node cannot open.
fn check_state(state_path: &Path, uid: u32) -> Result<()> {
    let key = state_path.with_extension("capture-ca.key");
    if !key.exists() {
        bail!(
            "no capture CA for the Node state {}: start the Node once first, or set XENON_NODE_STATE (or XENON_NODE_NAME) as the Node has it",
            state_path.display()
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let registry = Registry::path_for(state_path);
        for path in [
            state_path.to_path_buf(),
            key,
            state_path.with_extension("capture-ca.pem"),
            registry.clone(),
            registry.with_extension("json.lock"),
        ] {
            if let Ok(meta) = std::fs::metadata(&path) {
                if meta.uid() != uid {
                    bail!(
                        "{} is owned by user {}, not by you (user {uid}): run the setup as the Node's user",
                        path.display(),
                        meta.uid()
                    );
                }
            }
        }
    }
    #[cfg(not(unix))]
    let _ = uid;
    Ok(())
}

/// `xenon-node ios-capture-setup`: write the CA profile to `out_dir`, record the phone as set up
/// again (not set up until it fetches its PAC file), and return what to tell the person.
pub fn run_setup(
    state_path: &Path,
    node_name: &str,
    config: &IosProxyConfig,
    proxy_host: &str,
    udid: &str,
    out_dir: &Path,
) -> Result<String> {
    if !valid_udid(udid) {
        bail!("{udid:?} is not an iPhone udid (letters, digits and dashes)");
    }
    #[cfg(unix)]
    check_state(state_path, unsafe { libc::geteuid() })?;
    #[cfg(not(unix))]
    check_state(state_path, 0)?;
    let ca = CaptureCa::load_or_create(state_path)?;
    let hash = ca_sha256(&ca);
    std::fs::create_dir_all(out_dir).with_context(|| format!("creating {}", out_dir.display()))?;
    let profile = std::path::absolute(out_dir.join(format!("{udid}-capture-ca.mobileconfig")))?;
    std::fs::write(&profile, mobileconfig(ca.cert_der(), &hash, node_name))
        .with_context(|| format!("writing {}", profile.display()))?;
    let phone = Registry::reset_on_disk(
        &Registry::path_for(state_path),
        config.ports.clone(),
        udid,
        &hash,
    )?;
    let port = phone.port;
    let pac = pac_url(proxy_host, config.pac_port, udid, &phone.token);
    Ok(format!(
        "iPhone {udid}: capture port {port}.
PAC URL:    {pac}
CA profile: {profile}
Node state: {state}

On the phone, once:
  1. Join a Wi-Fi network from which this Mac ({proxy_host}) is reachable.
  2. Settings > Wi-Fi > (i) next to that network > Configure Proxy > Automatic, URL:
     {pac}
     Tap Save, then check the network's page reads Configure Proxy: Automatic.
  3. Install the CA profile (AirDrop or mail it to the phone, then Settings > General >
     VPN & Device Management), then turn on full trust for \"Xenon capture CA\" in
     Settings > General > About > Certificate Trust Settings.
  4. Recommended: cellular data off (or no SIM), and Auto-Join on for that Wi-Fi.

The phone is offered for network capture once it fetches its PAC file from this Node while the
Node runs (turn its Wi-Fi off and on). Any earlier setup of this phone is cleared, and its old
PAC URL no longer works. The URL holds a secret: keep it to the phone. A phone moved to another
Node is set up again there.
",
        profile = profile.display(),
        state = state_path.display()
    ))
}

// ── PAC file ────────────────────────────────────────────────────────────────────────────────────

/// Hosts a phone must reach itself: capturing them would break push, iCloud and updates (and
/// pinned Apple clients refuse our certificate anyway).
pub const APPLE_HOSTS: &[&str] = &[
    "apple.com",
    "*.apple.com",
    "icloud.com",
    "*.icloud.com",
    "aaplimg.com",
    "*.aaplimg.com",
    "apple-dns.net",
    "*.apple-dns.net",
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

/// The one rule table, first match wins; a host no rule names goes through the proxy. `pac_for`
/// writes it as JavaScript and `route_for` evaluates it in Rust, the oracle the PAC's tests check
/// against. `own` is this machine's other names and its addresses: the proxy refuses them (a
/// phone must not reach the Node's own services through it), so the phone goes to them itself.
fn rules(mac_host: &str, own: &[String], private_through_proxy: bool) -> Vec<(Matcher, Route)> {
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
        own.iter()
            .map(|host| (Matcher::Host(normalised(host)), Route::Direct)),
    );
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
pub fn route_for(host: &str, mac_host: &str, own: &[String], private_through_proxy: bool) -> Route {
    let host = normalised(host);
    rules(mac_host, own, private_through_proxy)
        .into_iter()
        .find(|(matcher, _)| matcher.matches(&host))
        .map_or(Route::Proxy, |(_, route)| route)
}

/// The PAC file for a phone whose capture port is `port` on `proxy_host` (this machine's name as
/// the phone knows it). Every proxy answer ends `; DIRECT`, so a phone stays online when the Node
/// is down. No `dnsResolve`: it blocks iOS's networking on a slow resolver.
pub fn pac_for(proxy_host: &str, own: &[String], port: u16, private_through_proxy: bool) -> String {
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
    for (matcher, route) in rules(proxy_host, own, private_through_proxy) {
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

/// What a phone must reach itself rather than through its proxy, which refuses them: `bind`, this
/// machine's addresses now (read per PAC fetch, since DHCP and Wi-Fi change them) and its host
/// names. A name that merely resolves to one of these is not covered: the PAC does no lookup.
pub fn own_hosts(bind: IpAddr) -> Vec<String> {
    let mut hosts = vec![bind.to_canonical().to_string()];
    // Unreadable, the guard still refuses them: those connections fail rather than loop.
    for ip in own_addresses().unwrap_or_default() {
        hosts.push(ip.to_canonical().to_string());
    }
    hosts.extend(host_names().iter().cloned());
    hosts.sort();
    hosts.dedup();
    hosts
}

/// This machine's `hostname`, with and without its domain: names a phone may be given for it.
fn host_names() -> &'static [String] {
    static NAMES: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    NAMES.get_or_init(|| {
        let Some(name) = std::process::Command::new("hostname")
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .trim()
                    .to_ascii_lowercase()
            })
            .filter(|n| !n.is_empty())
        else {
            return Vec::new();
        };
        let mut names = vec![name.trim_end_matches('.').to_string()];
        if let Some((short, _)) = names[0].split_once('.') {
            names.push(short.to_string());
        }
        names
    })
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

/// Called on each PAC request before the phone is looked up and after its fetch is recorded: takes
/// in a setup written by another process, and updates what this Node offers.
pub type Refresh = Arc<dyn Fn() + Send + Sync>;

/// Serve `/ios/<udid>/<token>.pac` on `bind:pac_port` for the phones in `allow`. Bound before it returns,
/// so a port that is taken turns iOS capture off instead of leaving phones offered that cannot
/// reach their PAC file.
pub fn serve_pac(
    config: Arc<IosProxyConfig>,
    registry: Arc<Mutex<Registry>>,
    proxy_host: String,
    refresh: Refresh,
) -> Result<JoinHandle<()>> {
    let addr = SocketAddr::new(config.bind, config.pac_port);
    let listener = std::net::TcpListener::bind(addr)
        .with_context(|| format!("the PAC server cannot listen on {addr}"))?;
    listener.set_nonblocking(true)?;
    let listener = TcpListener::from_std(listener)?;
    Ok(tokio::spawn(serve_pac_on(
        listener, config, registry, proxy_host, refresh,
    )))
}

pub async fn serve_pac_on(
    listener: TcpListener,
    config: Arc<IosProxyConfig>,
    registry: Arc<Mutex<Registry>>,
    proxy_host: String,
    refresh: Refresh,
) {
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(e) => {
                // Out of descriptors and the like: ending here would leave every phone offered
                // with no PAC file to fetch.
                tracing::debug!("iOS capture: PAC accept failed: {e}");
                tokio::time::sleep(StdDuration::from_millis(100)).await;
                continue;
            }
        };
        let ip = peer.ip().to_canonical();
        // Closed without a word: a stranger learns nothing, not even that this is a PAC server.
        if !config.allow.iter().any(|net| net.contains(&ip)) {
            continue;
        }
        let (config, registry, proxy_host, refresh) = (
            config.clone(),
            registry.clone(),
            proxy_host.clone(),
            refresh.clone(),
        );
        tokio::spawn(async move {
            let _ = tokio::time::timeout(
                PAC_READ_TIMEOUT,
                answer_pac(stream, ip, config, registry, proxy_host, refresh),
            )
            .await;
        });
    }
}

async fn answer_pac(
    mut stream: TcpStream,
    from: IpAddr,
    config: Arc<IosProxyConfig>,
    registry: Arc<Mutex<Registry>>,
    proxy_host: String,
    refresh: Refresh,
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
        // `/ios/<udid>/<token>.pac`: the token is what the setup printed for that phone.
        let phone = path
            .strip_prefix("/ios/")
            .and_then(|rest| rest.strip_suffix(".pac"))
            .and_then(|rest| rest.split_once('/'))
            .filter(|(udid, token)| valid_udid(udid) && !token.is_empty())
            .map(|(udid, token)| (udid.to_string(), token.to_string()));
        // Only a GET proves the phone's Wi-Fi proxy is set; a HEAD from anything is a probe.
        let record = method == "GET";
        // Reloading the record, binding ports and reading the interfaces block: off the runtime,
        // and only for a request shaped like a phone's.
        let reply = match phone {
            None => None,
            Some((udid, token)) => tokio::task::spawn_blocking(move || {
                // A phone set up since this Node last looked is known before it is answered.
                refresh();
                let reply = pac_reply(&udid, &token, from, &config, &registry, &proxy_host, record);
                if record && reply.is_some() {
                    refresh();
                }
                reply
            })
            .await
            .ok()
            .flatten(),
        };
        match reply {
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

/// The PAC for a known phone named with its token, with the fetch recorded: that is the proof
/// its Wi-Fi proxy is set. A wrong token is the same as an unknown phone, and records nothing.
fn pac_reply(
    udid: &str,
    token: &str,
    from: IpAddr,
    config: &IosProxyConfig,
    registry: &Mutex<Registry>,
    proxy_host: &str,
    record: bool,
) -> Option<String> {
    let port = {
        let mut registry = registry.lock().ok()?;
        let phone = registry.phone(udid)?;
        if !token_matches(&phone.token, token) {
            return None;
        }
        let port = phone.port;
        if record {
            registry.pac_served(udid, from, Utc::now());
            if let Err(e) = registry.save() {
                tracing::warn!("iOS capture: cannot save the phone record: {e:#}");
            }
        }
        port
    };
    // Only for the phone itself: reading the interfaces (and the host name) is not free.
    let own = own_hosts(config.bind);
    Some(pac_for(proxy_host, &own, port, config.allow_private))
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

    /// A record written before the PAC token has a proof whose PAC URL no longer works.
    #[test]
    fn a_record_without_a_token_is_not_set_up() {
        let dir = tempfile::tempdir().unwrap();
        let mut registry = Registry::load(&dir.path().join("r.json")).unwrap();
        registry.reset("u", "x");
        registry.pac_served("u", "192.168.1.50".parse().unwrap(), now());
        registry.phones.get_mut("u").unwrap().token.clear();
        assert!(!registry.is_set_up("u", "x"));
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
            "apple.com",
            "icloud.com",
            "x.aaplimg.com",
            "aaplimg.com",
            "x.apple-dns.net",
            "apple-dns.net",
        ] {
            assert_eq!(route_for(host, MAC, &[], true), Route::Direct, "{host}");
        }
        assert_eq!(route_for("example.com", MAC, &[], true), Route::Proxy);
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
            assert_eq!(route_for(host, MAC, &[], true), Route::Proxy, "{host}");
            assert_eq!(route_for(host, MAC, &[], false), Route::Direct, "{host}");
        }
        assert_eq!(route_for("172.32.0.1", MAC, &[], false), Route::Proxy);
    }

    #[test]
    fn pac_keeps_the_mac_mini_direct() {
        for host in ["mac.local", "MAC.local", "localhost", "127.0.0.1"] {
            assert_eq!(route_for(host, MAC, &[], true), Route::Direct, "{host}");
        }
        assert_eq!(
            route_for("192.168.1.2", "192.168.1.2", &[], true),
            Route::Direct
        );
    }

    #[test]
    fn pac_keeps_link_local_direct_and_private_v6_follows_the_switch() {
        for host in ["169.254.1.1", "fe80::1", "febf::1", "[fe80::1]"] {
            assert_eq!(route_for(host, MAC, &[], true), Route::Direct, "{host}");
        }
        for host in ["fd12::1", "fc00::1", "[fd12::1]"] {
            assert_eq!(route_for(host, MAC, &[], true), Route::Proxy, "{host}");
            assert_eq!(route_for(host, MAC, &[], false), Route::Direct, "{host}");
        }
        assert_eq!(route_for("2606:4700::1111", MAC, &[], false), Route::Proxy);
        assert_eq!(route_for("fec0::1", MAC, &[], true), Route::Proxy);
    }

    #[test]
    fn a_trailing_dot_is_the_same_host() {
        assert_eq!(
            route_for("gateway.icloud.com.", MAC, &[], true),
            Route::Direct
        );
        assert_eq!(route_for("staging.", MAC, &[], false), Route::Direct);
        assert_eq!(route_for("MAC.local.", MAC, &[], true), Route::Direct);
    }

    /// The generated JavaScript, run by node with stand-ins for the PAC built-ins, must answer as
    /// `route_for` does. Skipped on a developer's machine without `node`; on CI (`CI` set) a
    /// missing `node` fails it, so the check cannot quietly stop running there.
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
            "apple.com",
            "x.aaplimg.com",
            "192.168.1.10",
            "192.168.1.11",
            "fd12::10",
            "[fd12::10]",
            "fd12::11",
            "lab-mac.lan",
            "LAB-MAC.lan.",
        ];
        let own = vec![
            "192.168.1.10".to_string(),
            "fd12::10".to_string(),
            "lab-mac.lan".to_string(),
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
            let pac = pac_for(MAC, &own, 19100, private);
            let input = serde_json::json!({ "pac": pac, "hosts": hosts.to_vec() }).to_string();
            let child = Command::new("node")
                .arg("-e")
                .arg(script)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn();
            let Ok(mut child) = child else {
                assert!(
                    std::env::var_os("CI").is_none(),
                    "node is not installed: the PAC parity test must run on CI"
                );
                eprintln!(
                    "SKIPPED the_pac_javascript_agrees_with_route_for: node is not installed"
                );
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
                let expected = match route_for(host, MAC, &own, private) {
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
        let pac = pac_for(MAC, &[], 19100, true);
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
        let closed = pac_for(MAC, &[], 19100, false);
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
            Arc::new(|| {}),
        ));
        (addr, registry, dir)
    }

    /// The phone's PAC path, with the token its setup made.
    fn pac_path(registry: &Mutex<Registry>) -> String {
        let token = registry
            .lock()
            .unwrap()
            .phone("UDID1")
            .unwrap()
            .token
            .clone();
        format!("/ios/UDID1/{token}.pac")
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
        let reply = get(addr, &pac_path(&registry)).await;
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
        assert!(reply.contains("application/x-ns-proxy-autoconfig"));
        assert!(reply.contains("PROXY mac.local:19100; DIRECT"));
        // The Node's own address, which its proxy refuses, is reached directly.
        assert!(
            reply.contains("host === \"127.0.0.1\") return \"DIRECT\""),
            "{reply}"
        );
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
        let reply = get(addr, &pac_path(&registry)).await;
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
        assert!(get(addr, "/ios/NOPE/abc.pac")
            .await
            .starts_with("HTTP/1.1 404"));
        assert!(get(addr, "/elsewhere").await.starts_with("HTTP/1.1 404"));
    }

    #[tokio::test]
    async fn a_head_request_does_not_count_as_the_phone_fetching_its_pac() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (addr, registry, _dir) = pac_server("127.0.0.0/8").await;
        let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
        s.write_all(format!("HEAD {} HTTP/1.1\r\nHost: x\r\n\r\n", pac_path(&registry)).as_bytes())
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
    fn ca_sha256_is_the_same_on_every_start() {
        // The setup command and the Node are separate processes, and the Node restarts: both
        // must name one CA by one hash, though its certificate is signed afresh each time.
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("node.json");
        let first = CaptureCa::load_or_create(&state).unwrap();
        let again = CaptureCa::load_or_create(&state).unwrap();
        assert_eq!(ca_sha256(&first), ca_sha256(&again));
        let other = CaptureCa::load_or_create(&dir.path().join("other.json")).unwrap();
        assert_ne!(ca_sha256(&first), ca_sha256(&other));
    }

    // ── Setup and the running Node ───────────────────────────────────────────────────────────

    fn ca() -> Arc<CaptureCa> {
        let dir = tempfile::tempdir().unwrap();
        CaptureCa::load_or_create(&dir.path().join("node.json")).unwrap()
    }

    #[test]
    fn mobileconfig_carries_only_the_ca() {
        let ca = ca();
        let text = mobileconfig(ca.cert_der(), &ca_sha256(&ca), "lab-mac");
        let profile = plist::Value::from_reader_xml(text.as_bytes()).unwrap();
        let profile = profile.as_dictionary().unwrap();
        assert_eq!(
            profile.get("PayloadType").and_then(|v| v.as_string()),
            Some("Configuration")
        );
        assert_eq!(
            profile.get("PayloadIdentifier").and_then(|v| v.as_string()),
            Some("dev.xenon.capture-ca.lab-mac")
        );
        let payloads = profile.get("PayloadContent").unwrap().as_array().unwrap();
        assert_eq!(payloads.len(), 1, "one payload, no Wi-Fi or proxy");
        let payload = payloads[0].as_dictionary().unwrap();
        assert_eq!(
            payload.get("PayloadType").and_then(|v| v.as_string()),
            Some("com.apple.security.root")
        );
        assert_eq!(
            payload.get("PayloadContent").and_then(|v| v.as_data()),
            Some(ca.cert_der())
        );
        assert!(!text.contains("com.apple.wifi") && !text.contains("Proxy"));
    }

    #[test]
    fn mobileconfig_uuid_is_stable_for_one_ca() {
        let uuids = |text: String| -> Vec<String> {
            let profile = plist::Value::from_reader_xml(text.as_bytes()).unwrap();
            let profile = profile.as_dictionary().unwrap().clone();
            let payload = profile.get("PayloadContent").unwrap().as_array().unwrap()[0]
                .as_dictionary()
                .unwrap()
                .clone();
            [profile, payload]
                .iter()
                .map(|d| {
                    d.get("PayloadUUID")
                        .unwrap()
                        .as_string()
                        .unwrap()
                        .to_string()
                })
                .collect()
        };
        let (a, b) = (ca(), ca());
        let first = uuids(mobileconfig(a.cert_der(), &ca_sha256(&a), "n"));
        // Reinstalling the profile replaces it: the same UUIDs for the same CA.
        assert_eq!(
            first,
            uuids(mobileconfig(a.cert_der(), &ca_sha256(&a), "n"))
        );
        assert_ne!(
            first,
            uuids(mobileconfig(b.cert_der(), &ca_sha256(&b), "n"))
        );
        assert_ne!(first[0], first[1]);
        for uuid in &first {
            assert_eq!(uuid.len(), 36, "{uuid}");
            assert_eq!(uuid.matches('-').count(), 4, "{uuid}");
        }
    }

    #[test]
    fn a_save_keeps_a_setup_written_meanwhile() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        // The running Node's view, loaded at start.
        let mut node = Registry::load(&path).unwrap();
        node.reset("A", "ca");
        node.save().unwrap();
        // The setup command, another process, sets up B.
        let b_port = Registry::reset_on_disk(&path, DEFAULT_PORTS, "B", "ca")
            .unwrap()
            .port;
        // The Node records A's fetch and saves: B survives, and the Node now knows it.
        node.pac_served("A", "192.168.1.50".parse().unwrap(), now());
        node.save().unwrap();
        assert_eq!(node.phone("B").map(|p| p.port), Some(b_port));
        let disk = Registry::load(&path).unwrap();
        assert!(disk.is_set_up("A", "ca"));
        assert_eq!(disk.phone("B").map(|p| p.port), Some(b_port));
        assert_ne!(disk.phone("A").unwrap().port, b_port);
    }

    #[test]
    fn a_setup_again_is_not_undone_by_the_nodes_older_proof() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        let mut node = Registry::load(&path).unwrap();
        node.reset("A", "old-ca");
        node.pac_served("A", "192.168.1.50".parse().unwrap(), Utc::now());
        node.save().unwrap();
        let port = node.phone("A").unwrap().port;
        // Set up again, against a new CA, while the Node still holds the old proof.
        std::thread::sleep(StdDuration::from_millis(5));
        assert_eq!(
            Registry::reset_on_disk(&path, DEFAULT_PORTS, "A", "new-ca")
                .unwrap()
                .port,
            port
        );
        node.save().unwrap();
        assert!(!node.is_set_up("A", "old-ca") && !node.is_set_up("A", "new-ca"));
        let disk = Registry::load(&path).unwrap();
        assert_eq!(disk.phone("A").unwrap().ca_sha256, "new-ca");
        assert_eq!(disk.phone("A").unwrap().pac_seen_at, None);
        // The phone fetching its PAC after the setup is proof again.
        node.pac_served("A", "192.168.1.50".parse().unwrap(), Utc::now());
        node.save().unwrap();
        assert!(Registry::load(&path).unwrap().is_set_up("A", "new-ca"));
    }

    #[test]
    fn a_fetch_after_the_setup_counts_though_the_node_saves_first() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        let mut node = Registry::load(&path).unwrap();
        Registry::reset_on_disk(&path, DEFAULT_PORTS, "A", "ca").unwrap();
        assert!(node.reload_if_changed().unwrap());
        node.pac_served("A", "192.168.1.50".parse().unwrap(), Utc::now());
        node.save().unwrap();
        // The setup's own copy on disk (no proof) does not wipe the Node's later proof.
        assert!(node.is_set_up("A", "ca"));
        assert!(Registry::load(&path).unwrap().is_set_up("A", "ca"));
    }

    #[test]
    fn the_node_reloads_only_when_the_file_changed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        let mut node = Registry::load(&path).unwrap();
        assert!(!node.reload_if_changed().unwrap());
        Registry::reset_on_disk(&path, DEFAULT_PORTS, "B", "ca").unwrap();
        assert!(node.reload_if_changed().unwrap());
        assert!(node.phone("B").is_some());
        assert!(!node.reload_if_changed().unwrap());
        // Its own save is not a change to reload.
        node.reset("C", "ca");
        node.save().unwrap();
        assert!(!node.reload_if_changed().unwrap());
    }

    #[test]
    fn a_pruned_phone_stays_pruned_after_a_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        let mut first = Registry::load(&path).unwrap();
        first.reset("old", "ca");
        first.pac_served(
            "old",
            "192.168.1.50".parse().unwrap(),
            now() - Duration::days(40),
        );
        first.save().unwrap();
        let mut node = Registry::load(&path).unwrap();
        node.prune(now());
        node.save().unwrap();
        assert!(Registry::load(&path).unwrap().phone("old").is_none());
        // Set up again later: back.
        Registry::reset_on_disk(&path, DEFAULT_PORTS, "old", "ca").unwrap();
        node.save().unwrap();
        assert!(node.phone("old").is_some());
    }

    #[test]
    fn setup_on_disk_names_no_port_outside_the_range() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        Registry::reset_on_disk(&path, 20000..=20000, "A", "ca").unwrap();
        assert!(Registry::reset_on_disk(&path, 20000..=20000, "B", "ca").is_err());
    }

    #[test]
    fn udids_are_checked_before_they_name_a_file_or_url() {
        assert!(valid_udid("00008150-000A1B2C3D4E001C"));
        assert!(valid_udid("1d4f0c5e3b2a69788c9b0e1f2a3b4c5d6e7f8091"));
        for bad in ["", "../x", "a/b", "a b", "a.pac", &"x".repeat(65)] {
            assert!(!valid_udid(bad), "{bad}");
        }
    }

    #[test]
    fn the_setup_command_writes_the_profile_and_records_the_phone() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("node-lab.json");
        let out = dir.path().join("out");
        let config = IosProxyConfig {
            bind: "192.168.1.10".parse().unwrap(),
            allow: vec!["192.168.1.0/24".parse().unwrap()],
            ports: 19100..=19199,
            pac_port: 19099,
            allow_private: true,
        };
        let udid = "00008150-000A1B2C3D4E001C";
        // The Node started once: its CA exists.
        let node_ca = CaptureCa::load_or_create(&state).unwrap();
        let text = run_setup(&state, "lab", &config, "lab-mac.local", udid, &out).unwrap();
        let profile = out.join(format!("{udid}-capture-ca.mobileconfig"));
        assert!(profile.is_file());
        assert!(text.contains("19100"), "{text}");
        assert!(
            text.contains(&format!(
                "http://lab-mac.local:19099/ios/{udid}/{}.pac",
                phone_token(&state, udid)
            )),
            "{text}"
        );
        assert!(text.contains(&profile.display().to_string()), "{text}");
        assert!(text.contains(&state.display().to_string()), "{text}");
        let ca = CaptureCa::load_or_create(&state).unwrap();
        let registry = Registry::load(&Registry::path_for(&state)).unwrap();
        let phone = registry.phone(udid).unwrap();
        assert_eq!(
            (phone.port, phone.ca_sha256.as_str()),
            (19100, ca_sha256(&ca).as_str())
        );
        assert!(!registry.is_set_up(udid, &ca_sha256(&ca)));
        // The phone trusts the very certificate the Node puts in its chain.
        let written = std::fs::read_to_string(&profile).unwrap();
        let payload = plist::Value::from_reader_xml(written.as_bytes()).unwrap();
        let der = payload.as_dictionary().unwrap()["PayloadContent"]
            .as_array()
            .unwrap()[0]
            .as_dictionary()
            .unwrap()["PayloadContent"]
            .as_data()
            .unwrap()
            .to_vec();
        assert_eq!(der, node_ca.cert_der());
        assert_eq!(der, ca.cert_der());
        assert!(run_setup(&state, "lab", &config, "lab-mac.local", "../x", &out).is_err());
    }

    fn phone_token(state: &Path, udid: &str) -> String {
        Registry::load(&Registry::path_for(state))
            .unwrap()
            .phone(udid)
            .unwrap()
            .token
            .clone()
    }

    fn setup_config() -> IosProxyConfig {
        IosProxyConfig {
            bind: "192.168.1.10".parse().unwrap(),
            allow: vec!["192.168.1.0/24".parse().unwrap()],
            ports: 19100..=19199,
            pac_port: 19099,
            allow_private: true,
        }
    }

    #[test]
    fn setup_refuses_a_state_whose_node_never_started() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("node-wrong.json");
        let err = run_setup(
            &state,
            "lab",
            &setup_config(),
            "lab-mac.local",
            "00008150-000A1B2C3D4E001C",
            &dir.path().join("out"),
        )
        .unwrap_err();
        let message = format!("{err:#}");
        assert!(message.contains("start the Node once first"), "{message}");
        assert!(message.contains(&state.display().to_string()), "{message}");
        // Nothing made: no fresh CA, no record.
        assert!(!state.with_extension("capture-ca.key").exists());
        assert!(!Registry::path_for(&state).exists());
    }

    #[cfg(unix)]
    #[test]
    fn setup_refuses_a_state_owned_by_another_user() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("node.json");
        CaptureCa::load_or_create(&state).unwrap();
        let me = unsafe { libc::geteuid() };
        assert!(check_state(&state, me).is_ok());
        let message = format!("{:#}", check_state(&state, me + 1).unwrap_err());
        assert!(message.contains("owned by"), "{message}");
        assert!(message.contains("capture-ca.key"), "{message}");
    }

    #[test]
    fn a_phone_moved_off_a_shared_port_must_fetch_its_pac_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        // The file gives port 19100 to B, set up later; this copy gave it to A, fetched.
        let mut other = Registry::load(&path).unwrap();
        other.reset("B", "ca");
        let mut node = Registry::load(&dir.path().join("elsewhere.json")).unwrap();
        node.reset("A", "ca");
        node.pac_served("A", "192.168.1.50".parse().unwrap(), Utc::now());
        std::thread::sleep(StdDuration::from_millis(5));
        other.reset("B", "ca");
        other.save().unwrap();
        node.path = path.clone();
        node.save().unwrap();
        assert_eq!(node.phone("B").unwrap().port, 19100);
        let a = node.phone("A").unwrap();
        assert_ne!(a.port, 19100);
        // Its old address proved nothing about the new port.
        assert_eq!((a.pac_seen_at, a.pac_addr), (None, None));
    }

    #[test]
    fn the_snapshot_lists_only_what_was_noted() {
        let mut changes = changes();
        let before = *changes.borrow_and_update();
        assert!(!is_set_up("SNAP-1"));
        note_set_up("SNAP-1", true);
        assert!(is_set_up("SNAP-1"));
        assert!(changes.has_changed().unwrap());
        assert_ne!(*changes.borrow_and_update(), before);
        note_set_up("SNAP-1", false);
        assert!(!is_set_up("SNAP-1"));
    }

    #[test]
    fn the_private_switch_reads_words_and_refuses_anything_else() {
        let with = |value: &str| {
            parse_config(env(&[
                ("XENON_IOS_CAPTURE_BIND", "192.168.1.10"),
                ("XENON_IOS_CAPTURE_ALLOW", "192.168.1.0/24"),
                ("XENON_IOS_CAPTURE_PRIVATE", value),
            ]))
        };
        for off in ["0", "false", "OFF", "No", " off "] {
            assert!(!with(off).unwrap().unwrap().allow_private, "{off}");
        }
        for on in ["1", "true", "On", "YES"] {
            assert!(with(on).unwrap().unwrap().allow_private, "{on}");
        }
        for bad in ["2", "disabled", "nope"] {
            let message = format!("{:#}", with(bad).unwrap_err());
            assert!(message.contains("XENON_IOS_CAPTURE_PRIVATE"), "{message}");
        }
    }

    #[test]
    fn a_phone_moved_off_its_port_by_a_new_range_must_fetch_its_pac_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut registry = Registry::load(&dir.path().join("r.json"))
            .unwrap()
            .with_ports(20000..=20009);
        registry.reset("u", "ca");
        registry.pac_served("u", "192.168.1.50".parse().unwrap(), now());
        registry.note_used("u", now());
        let token = registry.phone("u").unwrap().token.clone();
        let mut registry = registry.with_ports(21000..=21009);
        assert_eq!(registry.port_for("u").unwrap(), 21000);
        let phone = registry.phone("u").unwrap();
        assert_eq!(
            (phone.pac_seen_at, phone.pac_addr, phone.used_at),
            (None, None, None)
        );
        // The setup itself stands: the phone's PAC URL is unchanged.
        assert_eq!(phone.token, token);
        assert!(!registry.is_set_up("u", "ca"));
    }

    #[test]
    fn reset_makes_a_new_unguessable_token() {
        let dir = tempfile::tempdir().unwrap();
        let mut registry = Registry::load(&dir.path().join("r.json")).unwrap();
        // A port alone, never set up: no token, so no PAC URL works.
        registry.port_for("bare").unwrap();
        assert_eq!(registry.phone("bare").unwrap().token, "");
        registry.reset("u", "ca");
        let first = registry.phone("u").unwrap().token.clone();
        assert!(first.len() >= 32, "{first}");
        assert!(first.chars().all(|c| c.is_ascii_hexdigit()), "{first}");
        registry.reset("u", "ca");
        assert_ne!(registry.phone("u").unwrap().token, first);
    }

    #[test]
    fn a_setup_again_replaces_the_token_the_node_held() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        let mut node = Registry::load(&path).unwrap();
        node.reset("A", "ca");
        node.save().unwrap();
        let old = node.phone("A").unwrap().token.clone();
        std::thread::sleep(StdDuration::from_millis(5));
        let setup = Registry::reset_on_disk(&path, DEFAULT_PORTS, "A", "ca").unwrap();
        assert_ne!(setup.token, old);
        node.save().unwrap();
        assert_eq!(node.phone("A").unwrap().token, setup.token);
        assert_eq!(
            Registry::load(&path).unwrap().phone("A").unwrap().token,
            setup.token
        );
    }

    #[test]
    fn a_phone_in_use_is_not_forgotten_though_it_fetched_its_pac_long_ago() {
        let dir = tempfile::tempdir().unwrap();
        let mut registry = Registry::load(&dir.path().join("r.json")).unwrap();
        for udid in ["used", "gone"] {
            registry.reset(udid, "x");
            registry.pac_served(
                udid,
                "192.168.1.50".parse().unwrap(),
                now() - Duration::days(90),
            );
        }
        assert!(registry.note_used("used", now() - Duration::days(1)));
        registry.prune(now());
        assert!(registry.phone("used").is_some());
        assert!(registry.phone("gone").is_none());
    }

    #[test]
    fn the_last_use_is_stamped_at_most_hourly_and_survives_a_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        let mut registry = Registry::load(&path).unwrap();
        registry.reset("u", "x");
        assert!(!registry.note_used("nobody", now()));
        assert!(registry.note_used("u", now()));
        assert!(!registry.note_used("u", now() + Duration::minutes(59)));
        assert_eq!(registry.phone("u").unwrap().used_at, Some(now()));
        assert!(registry.note_used("u", now() + Duration::minutes(61)));
        registry.save().unwrap();
        let disk = Registry::load(&path).unwrap();
        assert_eq!(
            disk.phone("u").unwrap().used_at,
            Some(now() + Duration::minutes(61))
        );
        // A setup again clears it: the use was of the old setup.
        let mut disk = disk;
        disk.reset("u", "x");
        assert_eq!(disk.phone("u").unwrap().used_at, None);
    }

    #[test]
    fn a_newer_use_from_the_other_copy_is_kept_by_a_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        let mut node = Registry::load(&path).unwrap();
        node.reset("A", "ca");
        node.save().unwrap();
        let mut other = Registry::load(&path).unwrap();
        other.note_used("A", Utc::now());
        other.save().unwrap();
        node.save().unwrap();
        assert!(node.phone("A").unwrap().used_at.is_some());
    }

    #[test]
    fn records_written_before_tokens_and_use_still_load() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.ios-proxy.json");
        std::fs::write(
            &path,
            r#"{"phones":{"A":{"port":19100,"ca_sha256":"ca","reset_at":null,"pac_seen_at":null,"pac_addr":null}}}"#,
        )
        .unwrap();
        let registry = Registry::load(&path).unwrap();
        let phone = registry.phone("A").unwrap();
        assert_eq!((phone.token.as_str(), phone.used_at), ("", None));
    }

    #[test]
    fn pac_sends_the_macs_own_addresses_and_names_direct() {
        let own = vec![
            "192.168.1.10".to_string(),
            "fd12::10".to_string(),
            "lab-mac.lan".to_string(),
        ];
        for host in ["192.168.1.10", "fd12::10", "[fd12::10]", "LAB-MAC.lan"] {
            assert_eq!(route_for(host, MAC, &own, true), Route::Direct, "{host}");
            assert_eq!(route_for(host, MAC, &own, false), Route::Direct, "{host}");
        }
        // Its neighbours are still captured.
        assert_eq!(route_for("192.168.1.11", MAC, &own, true), Route::Proxy);
        assert_eq!(route_for("fd12::11", MAC, &own, true), Route::Proxy);
    }

    #[test]
    fn the_macs_own_hosts_hold_the_bind_address_and_its_interfaces() {
        let hosts = own_hosts("192.168.77.7".parse().unwrap());
        assert!(hosts.contains(&"192.168.77.7".to_string()), "{hosts:?}");
        assert!(hosts.contains(&"127.0.0.1".to_string()), "{hosts:?}");
    }

    #[tokio::test]
    async fn pac_server_needs_the_phones_token() {
        let (addr, registry, _dir) = pac_server("127.0.0.0/8").await;
        let token = registry
            .lock()
            .unwrap()
            .phone("UDID1")
            .unwrap()
            .token
            .clone();
        for path in [
            "/ios/UDID1.pac".to_string(),
            "/ios/UDID1/.pac".to_string(),
            "/ios/UDID1/wrong.pac".to_string(),
            format!("/ios/UDID1/{token}x.pac"),
            format!("/ios/UDID2/{token}.pac"),
        ] {
            let reply = get(addr, &path).await;
            assert!(reply.starts_with("HTTP/1.1 404"), "{path}: {reply}");
        }
        assert!(registry
            .lock()
            .unwrap()
            .phone("UDID1")
            .unwrap()
            .pac_seen_at
            .is_none());
        let reply = get(addr, &format!("/ios/UDID1/{token}.pac")).await;
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
    }

    #[test]
    fn own_addresses_include_loopback() {
        assert!(own_addresses()
            .unwrap()
            .contains(&"127.0.0.1".parse().unwrap()));
    }
}
