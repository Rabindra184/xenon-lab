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
use std::net::IpAddr;
use std::ops::RangeInclusive;
use std::path::{Path, PathBuf};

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

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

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
}
