//! What iOS cleanup does on the phone itself, over the services a paired Mac may use (usbmuxd →
//! lockdown): emptying an app's data container through `house_arrest`, and reading and writing the
//! accessibility switches lockdown exposes. Pure Rust (the `idevice` crate), so the Node needs no
//! tool beyond what it already uses, and nothing here goes near `devicectl` (ADR-0006).
//!
//! Limits found on a real iPhone (ADR-0013): `house_arrest` hands out the container of
//! development-signed apps only, the keychain is not in the container, and an app that is still
//! running keeps its preferences and memory, so the caller stops it first.

use crate::cleanup::Settings;
use anyhow::{anyhow, bail, Context, Result};
use futures_util::future::BoxFuture;
use idevice::afc::AfcClient;
use idevice::house_arrest::HouseArrestClient;
use idevice::lockdown::LockdownClient;
use idevice::provider::{IdeviceProvider, UsbmuxdProvider};
use idevice::usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdConnection};
use idevice::IdeviceService;

/// The lockdown domain of the accessibility switches.
const ACCESSIBILITY: &str = "com.apple.Accessibility";
/// The lockdown domain of the language and region (docs/adr/0024).
const INTERNATIONAL: &str = "com.apple.international";
/// Settings of `INTERNATIONAL` carry this prefix in `Settings`; the accessibility switches none,
/// as they did before these were recorded, so an older settings file still reads.
pub const INTL_PREFIX: &str = "intl/";
/// The UI language (`en-IN`, `de`). Writing it restarts the home screen and every app,
/// the runners included.
pub const LANGUAGE: &str = "intl/Language";
/// The region format (`en_IN`, `de_DE`): dates, numbers, first weekday.
pub const REGION: &str = "intl/Locale";
/// After a language write the home screen restarts and app launches are refused for about 12 s
/// (iPhone 17 Pro Max, iOS 27.2); nothing reports when it is back, so whoever writes waits.
pub const LANGUAGE_SETTLE: std::time::Duration = std::time::Duration::from_secs(15);

/// iOS settings put back at cleanup to what they were at the grant (CFG-020): the switches of
/// lockdown's accessibility domain that follow the Settings app and take a write, each exercised on
/// an iPhone (iOS 27.2). Not here because a write does not take: `ClosedCaptioningEnabledByiTunes`,
/// `SpeakAutoCorrectionsEnabledByiTunes`.
pub const IOS_SETTINGS: &[&str] = &[
    "AssistiveTouchEnabledByiTunes",
    "InvertDisplayEnabledByiTunes",
    "MonoAudioEnabledByiTunes",
    "VoiceOverTouchEnabledByiTunes",
    "ZoomTouchEnabledByiTunes",
];

/// System entries of a data container that are not the app's data and cannot be removed.
const CONTAINER_METADATA: &str = "/.com.apple.mobile_container_manager.metadata.plist";
const CONTAINER_SYSTEM_DIR: &str = "/SystemData";
/// Deeper than any real container; a guard against a link loop.
const MAX_DEPTH: usize = 64;

/// The device operations cleanup uses, so tests can stand in for the phone.
pub trait IosDevice: Send + Sync {
    /// The settings of `IOS_SETTINGS` the device reports, by key, and its language and region
    /// (`LANGUAGE`, `REGION`).
    fn settings<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Result<Settings>>;
    fn set_setting<'a>(
        &'a self,
        udid: &'a str,
        key: &'a str,
        value: &'a str,
    ) -> BoxFuture<'a, Result<()>>;
    /// The languages and region formats the device offers (`SupportedLanguages`,
    /// `SupportedLocales`), to refuse a locale it does not know before writing anything. Empty
    /// lists: unknown, nothing is refused.
    fn supported<'a>(
        &'a self,
        _udid: &'a str,
    ) -> BoxFuture<'a, Result<(Vec<String>, Vec<String>)>> {
        Box::pin(async { Ok((Vec::new(), Vec::new())) })
    }
    /// Remove everything in the app's data container; `false` if it was empty already. The app
    /// must not be running, and one pass is not enough: iOS writes an app's preferences back a
    /// few seconds after it stops, so the caller repeats this until it stays `false`.
    fn wipe_container<'a>(
        &'a self,
        udid: &'a str,
        bundle_id: &'a str,
    ) -> BoxFuture<'a, Result<bool>>;
    /// Whether the device is on its cable; true too when that cannot be told.
    fn attached<'a>(&'a self, _udid: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async { true })
    }
}

/// The attached device, through usbmuxd.
pub struct Usb;

pub async fn provider(udid: &str) -> Result<UsbmuxdProvider> {
    let mut mux = UsbmuxdConnection::default()
        .await
        .context("connecting to usbmuxd")?;
    let device = mux
        .get_device(udid)
        .await
        .map_err(|e| anyhow!("usbmuxd does not list the device: {e}"))?;
    Ok(device.to_provider(UsbmuxdAddr::default(), "xenon-node"))
}

pub(crate) async fn lockdown(udid: &str) -> Result<LockdownClient> {
    let provider = provider(udid).await?;
    let mut client = LockdownClient::connect(&provider)
        .await
        .map_err(|e| anyhow!("lockdown: {e}"))?;
    let pairing = provider
        .get_pairing_file()
        .await
        .map_err(|e| anyhow!("no pairing record for the device: {e}"))?;
    client
        .start_session(&pairing)
        .await
        .map_err(|e| anyhow!("lockdown session: {e}"))?;
    Ok(client)
}

/// The lockdown domains health sampling reads (docs/adr/0023); a domain the device refuses is
/// `None`, so the other still counts.
#[derive(Debug, Default)]
pub struct HealthValues {
    /// `com.apple.mobile.battery`.
    pub battery: Option<plist::Dictionary>,
    /// `com.apple.disk_usage`.
    pub disk: Option<plist::Dictionary>,
}

/// Battery and data-partition values over one lockdown session.
pub async fn health_values(udid: &str) -> Result<HealthValues> {
    let mut client = lockdown(udid).await?;
    let mut read = async |domain: &str| {
        client
            .get_value(None, Some(domain))
            .await
            .ok()
            .and_then(|v| v.into_dictionary())
    };
    let battery = read("com.apple.mobile.battery").await;
    let disk = read("com.apple.disk_usage").await;
    if battery.is_none() && disk.is_none() {
        bail!("lockdown answered neither the battery nor the disk-usage domain");
    }
    Ok(HealthValues { battery, disk })
}

impl IosDevice for Usb {
    fn attached<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let Ok(mut mux) = UsbmuxdConnection::default().await else {
                return true;
            };
            let Ok(devices) = mux.get_devices().await else {
                return true;
            };
            // Not Wi-Fi: a phone also synced over it stays listed with its cable out.
            devices
                .iter()
                .any(|d| d.udid == udid && matches!(d.connection_type, Connection::Usb))
        })
    }

    fn settings<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Result<Settings>> {
        Box::pin(async move {
            let mut client = lockdown(udid).await?;
            let value = client
                .get_value(None, Some(ACCESSIBILITY))
                .await
                .map_err(|e| anyhow!("reading {ACCESSIBILITY}: {e}"))?;
            let all = value
                .as_dictionary()
                .ok_or_else(|| anyhow!("{ACCESSIBILITY} is not a dictionary"))?;
            let mut settings: Settings = IOS_SETTINGS
                .iter()
                .filter_map(|key| {
                    let value = all.get(key)?;
                    let number = value
                        .as_signed_integer()
                        .or_else(|| value.as_boolean().map(i64::from))?;
                    Some((key.to_string(), Some(number.to_string())))
                })
                .collect();
            for name in [LANGUAGE, REGION] {
                let key = &name[INTL_PREFIX.len()..];
                let value = client
                    .get_value(Some(key), Some(INTERNATIONAL))
                    .await
                    .map_err(|e| anyhow!("reading {INTERNATIONAL} {key}: {e}"))?;
                if let Some(text) = value.as_string() {
                    settings.insert(name.to_string(), Some(text.to_string()));
                }
            }
            Ok(settings)
        })
    }

    fn set_setting<'a>(
        &'a self,
        udid: &'a str,
        key: &'a str,
        value: &'a str,
    ) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            if let Some(intl) = key.strip_prefix(INTL_PREFIX) {
                let mut client = lockdown(udid).await?;
                return client
                    .set_value(
                        intl,
                        plist::Value::String(value.to_string()),
                        Some(INTERNATIONAL),
                    )
                    .await
                    .map_err(|e| anyhow!("writing {intl}: {e}"));
            }
            let number: i64 = value
                .parse()
                .with_context(|| format!("{key} is not a number: {value}"))?;
            let mut client = lockdown(udid).await?;
            client
                .set_value(
                    key,
                    plist::Value::Integer(number.into()),
                    Some(ACCESSIBILITY),
                )
                .await
                .map_err(|e| anyhow!("writing {key}: {e}"))
        })
    }

    fn supported<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Result<(Vec<String>, Vec<String>)>> {
        Box::pin(async move {
            let mut client = lockdown(udid).await?;
            let list = |value: plist::Value| -> Vec<String> {
                value
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|v| v.as_string().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default()
            };
            let languages = client
                .get_value(Some("SupportedLanguages"), Some(INTERNATIONAL))
                .await
                .map_err(|e| anyhow!("reading SupportedLanguages: {e}"))?;
            let regions = client
                .get_value(Some("SupportedLocales"), Some(INTERNATIONAL))
                .await
                .map_err(|e| anyhow!("reading SupportedLocales: {e}"))?;
            Ok((list(languages), list(regions)))
        })
    }

    fn wipe_container<'a>(
        &'a self,
        udid: &'a str,
        bundle_id: &'a str,
    ) -> BoxFuture<'a, Result<bool>> {
        Box::pin(async move {
            let provider = provider(udid).await?;
            let service = HouseArrestClient::connect(&provider)
                .await
                .map_err(|e| anyhow!("house_arrest: {e}"))?;
            // Refused (`InstallationLookupFailed`) for anything not development-signed.
            let mut afc = service
                .vend_container(bundle_id)
                .await
                .map_err(|e| anyhow!("the device does not open the container: {e}"))?;
            wipe(&mut afc).await
        })
    }
}

/// The few file operations a wipe needs, so its rules are tested without a phone.
#[allow(async_fn_in_trait)]
pub trait ContainerFs {
    /// Names in a directory, without `.` and `..`.
    async fn list(&mut self, dir: &str) -> Result<Vec<String>>;
    async fn is_dir(&mut self, path: &str) -> Result<bool>;
    /// Remove a file, or a directory with everything in it.
    async fn remove_all(&mut self, path: &str) -> Result<()>;
}

impl ContainerFs for AfcClient {
    async fn list(&mut self, dir: &str) -> Result<Vec<String>> {
        let names = self
            .list_dir(dir)
            .await
            .map_err(|e| anyhow!("listing {dir}: {e}"))?;
        Ok(names
            .into_iter()
            .filter(|n| n != "." && n != "..")
            .collect())
    }

    async fn is_dir(&mut self, path: &str) -> Result<bool> {
        let info = self
            .get_file_info(path)
            .await
            .map_err(|e| anyhow!("reading {path}: {e}"))?;
        Ok(info.st_ifmt == "S_IFDIR")
    }

    async fn remove_all(&mut self, path: &str) -> Result<()> {
        AfcClient::remove_all(self, path)
            .await
            .map_err(|e| anyhow!("removing {path}: {e}"))
    }
}

fn is_system_entry(path: &str) -> bool {
    path == CONTAINER_METADATA || path == CONTAINER_SYSTEM_DIR
}

fn join(dir: &str, name: &str) -> String {
    format!("{}/{name}", dir.trim_end_matches('/'))
}

/// Empty a data container: everything goes except the directories iOS itself keeps (`Documents`,
/// `Library`, `Library/Caches`, `Library/Preferences`, `tmp`: the device refuses to remove some of
/// them, and an app expects them) and the container's system entries. Then look again: a file
/// that is still there is an error, never a silent leftover. `false`: it held no file to begin with.
pub async fn wipe<F: ContainerFs>(fs: &mut F) -> Result<bool> {
    // Looked at first, not counted while removing: the device empties a protected directory and
    // then reports the removal as refused, which would hide what was in it. The first file
    // settles it; a container can hold many thousands.
    let mut before = Vec::new();
    files_under(fs, "/", 0, 1, &mut before).await?;
    for name in fs.list("/").await? {
        let path = join("/", &name);
        if is_system_entry(&path) {
            continue;
        }
        if fs.is_dir(&path).await? {
            empty(fs, &path, 1).await?;
        } else {
            fs.remove_all(&path).await?;
        }
    }
    let mut left = Vec::new();
    files_under(fs, "/", 0, 5, &mut left).await?;
    if !left.is_empty() {
        bail!("still in the container: {}", left.join(", "));
    }
    Ok(!before.is_empty())
}

/// Remove what is in `dir`. A directory the device will not remove (it
/// empties `Library/Caches`, then refuses to remove the directory itself) is emptied instead.
async fn empty<F: ContainerFs>(fs: &mut F, dir: &str, depth: usize) -> Result<()> {
    if depth > MAX_DEPTH {
        bail!("{dir} is nested too deeply");
    }
    for name in fs.list(dir).await? {
        let path = join(dir, &name);
        if let Err(e) = fs.remove_all(&path).await {
            if !fs.is_dir(&path).await.unwrap_or(false) {
                return Err(e);
            }
            Box::pin(empty(fs, &path, depth + 1)).await?;
        }
    }
    Ok(())
}

/// The non-directories under `dir`, system entries aside; stops looking after `limit` of them.
async fn files_under<F: ContainerFs>(
    fs: &mut F,
    dir: &str,
    depth: usize,
    limit: usize,
    found: &mut Vec<String>,
) -> Result<()> {
    if depth > MAX_DEPTH {
        bail!("{dir} is nested too deeply");
    }
    for name in fs.list(dir).await? {
        let path = join(dir, &name);
        if is_system_entry(&path) {
            continue;
        }
        if found.len() >= limit {
            break;
        }
        if fs.is_dir(&path).await? {
            Box::pin(files_under(fs, &path, depth + 1, limit, found)).await?;
        } else {
            found.push(path);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    /// A container in memory: path → is it a directory. `protected` directories refuse removal
    /// after losing their contents, as iOS does for `Library/Caches`; `stuck` files refuse it.
    #[derive(Default)]
    struct Fake {
        entries: BTreeMap<String, bool>,
        protected: Vec<&'static str>,
        stuck: Vec<&'static str>,
    }

    impl Fake {
        fn with(paths: &[&str]) -> Fake {
            let mut fake = Fake::default();
            for path in paths {
                let (path, dir) = match path.strip_suffix('/') {
                    Some(dir) => (dir, true),
                    None => (*path, false),
                };
                // Parents exist too.
                let mut at = String::new();
                for part in path.trim_start_matches('/').split('/') {
                    at = format!("{at}/{part}");
                    fake.entries.entry(at.clone()).or_insert(true);
                }
                fake.entries.insert(path.to_string(), dir);
            }
            fake
        }

        fn paths(&self) -> Vec<&str> {
            self.entries.keys().map(String::as_str).collect()
        }
    }

    impl ContainerFs for Fake {
        async fn list(&mut self, dir: &str) -> Result<Vec<String>> {
            if dir == CONTAINER_SYSTEM_DIR {
                bail!("permission denied");
            }
            let prefix = join(dir, "");
            Ok(self
                .entries
                .keys()
                .filter_map(|p| p.strip_prefix(&prefix))
                .filter(|rest| !rest.is_empty() && !rest.contains('/'))
                .map(str::to_string)
                .collect())
        }

        async fn is_dir(&mut self, path: &str) -> Result<bool> {
            if path == CONTAINER_METADATA {
                bail!("permission denied");
            }
            self.entries
                .get(path)
                .copied()
                .ok_or_else(|| anyhow!("no such file: {path}"))
        }

        async fn remove_all(&mut self, path: &str) -> Result<()> {
            if self.stuck.contains(&path) {
                bail!("permission denied");
            }
            let inside = format!("{path}/");
            let stuck = self.stuck.clone();
            self.entries
                .retain(|p, _| !p.starts_with(&inside) || stuck.iter().any(|s| s.starts_with(p)));
            if self.protected.contains(&path) || self.entries.keys().any(|p| p.starts_with(&inside))
            {
                bail!("permission denied");
            }
            self.entries.remove(path);
            Ok(())
        }
    }

    fn app_container() -> Fake {
        let mut fake = Fake::with(&[
            "/.com.apple.mobile_container_manager.metadata.plist",
            "/SystemData/",
            "/Documents/marker.txt",
            "/Documents/deep/er/marker.txt",
            "/Library/Application Support/db.sqlite",
            "/Library/Caches/marker.txt",
            "/Library/Caches/com.example/fsCachedData/1",
            "/Library/Preferences/com.example.plist",
            "/tmp/marker.txt",
        ]);
        fake.protected = vec!["/Library/Caches", "/Library/Preferences"];
        fake
    }

    #[tokio::test]
    async fn a_wipe_leaves_only_the_directories_ios_keeps() {
        let mut fake = app_container();
        assert!(wipe(&mut fake).await.unwrap());
        assert_eq!(
            fake.paths(),
            [
                "/.com.apple.mobile_container_manager.metadata.plist",
                "/Documents",
                "/Library",
                "/Library/Caches",
                "/Library/Preferences",
                "/SystemData",
                "/tmp",
            ]
        );
        // The second pass finds nothing, which is how the caller knows the data stayed away.
        assert!(!wipe(&mut fake).await.unwrap());
        // Preferences written back after the app stopped are caught by a later pass.
        fake.entries
            .insert("/Library/Preferences/com.example.plist".into(), false);
        assert!(wipe(&mut fake).await.unwrap());
        assert!(!wipe(&mut fake).await.unwrap());
    }

    #[tokio::test]
    async fn a_file_that_will_not_go_fails_the_wipe() {
        let mut fake = app_container();
        fake.stuck = vec!["/Documents/deep/er/marker.txt"];
        let error = wipe(&mut fake).await.unwrap_err().to_string();
        assert!(error.contains("permission denied"), "{error}");

        // A file that survives without an error is caught by the second look.
        struct Forgetful(Fake);
        impl ContainerFs for Forgetful {
            async fn list(&mut self, dir: &str) -> Result<Vec<String>> {
                self.0.list(dir).await
            }
            async fn is_dir(&mut self, path: &str) -> Result<bool> {
                self.0.is_dir(path).await
            }
            async fn remove_all(&mut self, path: &str) -> Result<()> {
                if path == "/tmp/marker.txt" {
                    return Ok(());
                }
                self.0.remove_all(path).await
            }
        }
        let error = wipe(&mut Forgetful(app_container()))
            .await
            .unwrap_err()
            .to_string();
        assert_eq!(error, "still in the container: /tmp/marker.txt");
    }
}
