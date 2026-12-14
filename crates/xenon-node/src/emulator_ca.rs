//! The capture CA in an Android emulator's system trust store (docs/adr/0034, XEN-136).
//!
//! Only on an emulator with root reachable without restarting adbd: adbd already running as root,
//! or a `su` binary (the `google_apis` images). Never `adb root` (it restarts adbd, which ends
//! UiAutomator2 and scrcpy) and never `adb remount`. The Node mounts a tmpfs over
//! `/system/etc/security/cacerts` holding a copy of the store plus its CA as
//! `<subject_hash_old>.0`, labelled like the directory it covers, with the mount source
//! `xenon-ca`; unmounting it is the whole undo, and only a topmost `xenon-ca` mount is ever
//! unmounted. Android 14 reads the store from the Conscrypt APEX instead, per mount namespace, which no
//! image on the lab could be measured on: refused there. A real phone is never touched.
//!
//! What was mounted is recorded in the tunnel's `<state>.net.json` before it is mounted, and taken
//! down with the phone's proxy ([`crate::net_tunnel::Network::restore_device`]).

use anyhow::{anyhow, bail, Context, Result};
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::Duration;
use tokio::process::Command as Process;
use tokio::time::timeout;
use tracing::{info, warn};

/// A device capability: the Node can install its capture CA on this emulator.
pub const CAPABILITY: &str = "network.capture.ca";
/// The system trust store Android 13 and earlier read.
pub const SYSTEM_STORE: &str = "/system/etc/security/cacerts";
/// Where the certificate waits before it is copied in, removed afterwards.
const STAGE: &str = "/data/local/tmp/xenon-ca";
/// Android 14: trust comes from `/apex/com.android.conscrypt/cacerts`.
const FIRST_APEX_SDK: u32 = 34;
/// Every adb call; the install itself copies about 150 small files.
const ADB_TIMEOUT: Duration = Duration::from_secs(20);
/// A store with fewer certificates than this is not one to copy (a broken read).
const MIN_STORE: usize = 10;
/// Stacked mounts taken down at most, so a remount loop cannot spin.
const MAX_UNMOUNTS: usize = 5;
/// The mount source of the Node's tmpfs, as `/proc/mounts` shows it: what marks a mount as ours.
pub const MOUNT_SOURCE: &str = "xenon-ca";

/// Why the CA was not installed: a code for the Hub, the audit trail and the session's answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotInstalled {
    /// A real phone: nothing is installed on one (docs/adr/0034).
    RealDevice,
    /// Android 14 or later: the store is in the Conscrypt APEX.
    Android14,
    /// Neither adbd as root nor `su` (a `google_apis_playstore` image).
    NoRoot,
    /// Root was there and the install did not complete; nothing is left mounted.
    Failed,
    /// A real Android phone set up once for this CA (`crate::android_capture`): the CA is in its
    /// user store, so only apps that trust user CAs are read.
    UserCa,
}

impl NotInstalled {
    pub fn code(self) -> &'static str {
        match self {
            NotInstalled::RealDevice => "real_device",
            NotInstalled::Android14 => "android_14_or_later",
            NotInstalled::NoRoot => "no_root",
            NotInstalled::Failed => "install_failed",
            NotInstalled::UserCa => "user_ca",
        }
    }

    /// The code as the protocol carries it.
    pub fn reason(self) -> xenon_proto::CaptureCaReason {
        use xenon_proto::CaptureCaReason as R;
        match self {
            NotInstalled::RealDevice => R::RealDevice,
            NotInstalled::Android14 => R::Android14OrLater,
            NotInstalled::NoRoot => R::NoRoot,
            NotInstalled::Failed => R::InstallFailed,
            NotInstalled::UserCa => R::UserCa,
        }
    }
}

/// How the Node becomes root on the emulator, without restarting adbd.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Root {
    /// adbd already runs as root: `adb shell` is root.
    Adbd,
    /// `su 0` (a `google_apis` image).
    Su,
}

/// What the Node mounted, kept in `<state>.net.json` until it is taken down.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaMount {
    /// The store the tmpfs covers.
    pub path: String,
    /// The CA's file name in it, `<subject_hash_old>.0`: only a tmpfs holding it is ours.
    pub file: String,
}

// ── Which emulators can take it ─────────────────────────────────────────────────────────────────

/// Emulators probed able to take the CA, for the device capability. Filled when a device attaches.
static SUPPORTED: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Note what the attach probe found for `serial`.
pub fn note(serial: &str, supported: bool) {
    let mut all = SUPPORTED.lock().unwrap();
    all.retain(|s| s != serial);
    if supported {
        all.push(serial.to_string());
    }
}

/// Forget a device that left; it is probed again when it comes back.
pub fn forget(serial: &str) {
    SUPPORTED.lock().unwrap().retain(|s| s != serial);
}

/// Whether the device capability [`CAPABILITY`] is listed for `serial`.
pub fn supported(serial: &str) -> bool {
    SUPPORTED.lock().unwrap().iter().any(|s| s == serial)
}

/// Whether `serial` is named like an adb emulator. The probe also asks the emulator console and
/// the device's own properties before anything runs as root.
pub fn emulator_serial(serial: &str) -> bool {
    serial
        .strip_prefix("emulator-")
        .is_some_and(|port| !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()))
}

/// The `adb shell` command line that runs `script` as root.
fn as_root(root: Root, script: &str) -> Result<String> {
    if script.contains('\'') {
        bail!("a root script must not contain a single quote");
    }
    Ok(match root {
        Root::Adbd => format!("sh -c '{script}'"),
        Root::Su => format!("su 0 sh -c '{script}'"),
    })
}

async fn adb(adb: &str, serial: &str, args: &[&str]) -> Result<String> {
    let output = timeout(
        ADB_TIMEOUT,
        Process::new(adb)
            .arg("-s")
            .arg(serial)
            .args(args)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .context("adb timed out")?
    .context("running adb")?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!(
            "adb {} failed: {}",
            args.first().copied().unwrap_or_default(),
            if stderr.trim().is_empty() {
                stdout.as_str()
            } else {
                stderr.trim()
            }
        );
    }
    Ok(stdout)
}

/// Whether this emulator can take the CA, and how the Node is root on it. Runs `su` only on an
/// emulator that reports itself as one.
pub async fn probe(adb_path: &str, serial: &str) -> std::result::Result<Root, NotInstalled> {
    if !emulator_serial(serial) {
        return Err(NotInstalled::RealDevice);
    }
    // Only an emulator has a console: a phone that merely carries such a serial does not answer.
    if !console_answers(adb_path, serial).await {
        return Err(NotInstalled::RealDevice);
    }
    let prop = |name: &'static str| async move {
        adb(adb_path, serial, &["shell", "getprop", name])
            .await
            .unwrap_or_default()
    };
    if prop("ro.kernel.qemu").await != "1" && prop("ro.boot.qemu").await != "1" {
        return Err(NotInstalled::RealDevice);
    }
    let sdk: u32 = prop("ro.build.version.sdk").await.parse().unwrap_or(0);
    if sdk == 0 {
        return Err(NotInstalled::Failed);
    }
    if sdk >= FIRST_APEX_SDK {
        return Err(NotInstalled::Android14);
    }
    if adb(adb_path, serial, &["shell", "id -u"])
        .await
        .ok()
        .as_deref()
        == Some("0")
    {
        return Ok(Root::Adbd);
    }
    // `su` with no such binary exits non-zero with "inaccessible or not found".
    if adb(adb_path, serial, &["shell", "su 0 id -u"])
        .await
        .ok()
        .as_deref()
        == Some("0")
    {
        return Ok(Root::Su);
    }
    Err(NotInstalled::NoRoot)
}

/// Whether the emulator console on the serial's port answers `avd name` with a name. Through the
/// console itself (as network shaping does): `adb emu` answered nothing on the lab's emulator.
async fn console_answers(adb_path: &str, serial: &str) -> bool {
    #[cfg(test)]
    if let Some(answers) = tests::fake_console(adb_path) {
        return answers;
    }
    let _ = adb_path;
    let Some(port) = crate::network_profile::emulator_port(serial) else {
        return false;
    };
    use crate::network_profile::Console as _;
    crate::network_profile::EmulatorConsole
        .run(port, &["avd name".to_string()])
        .await
        .is_ok_and(|answers| {
            answers
                .first()
                .and_then(|lines| lines.first())
                .is_some_and(|name| !name.trim().is_empty())
        })
}

/// Probe a newly attached device for the capability: emulators only, never a real phone.
pub async fn probe_on_attach(adb_path: &str, serial: &str) {
    if !emulator_serial(serial) {
        return;
    }
    let result = probe(adb_path, serial).await;
    match result {
        Ok(root) => info!(serial, ?root, "emulator can take the capture CA"),
        Err(why) => info!(
            serial,
            reason = why.code(),
            "emulator cannot take the capture CA"
        ),
    }
    note(serial, result.is_ok());
}

/// Probe a newly attached emulator in the background, then wake `inventory` so the device is
/// stamped again with the capability: discovery never waits on adb or `su`. None for a serial
/// that is not an emulator's (nothing runs).
pub fn spawn_attach_probe<T: Send + Sync + 'static>(
    adb_path: &str,
    serial: &str,
    inventory: std::sync::Arc<tokio::sync::watch::Sender<T>>,
) -> Option<tokio::task::JoinHandle<()>> {
    if !emulator_serial(serial) {
        return None;
    }
    let (adb_path, serial) = (adb_path.to_string(), serial.to_string());
    Some(tokio::spawn(async move {
        probe_on_attach(&adb_path, &serial).await;
        if supported(&serial) {
            inventory.send_modify(|_| {});
        }
    }))
}

// ── Install and take down ───────────────────────────────────────────────────────────────────────

/// The root script that mounts the store: copy it aside, mount, put our CA in first, copy the
/// rest back, check the count, label. Any failure after the mount unmounts again, so a partial
/// store is never left (a store missing certificates is worse than one missing ours); and since
/// our file goes in first, a mount the script could not undo (killed, or `umount` failing) is
/// still recognisably ours to [`uninstall`].
///
/// The pushed certificate is also the go-ahead: killing the local adb does not stop the script
/// on the device, so a Node that gave up removes it ([`cancel`]) and the script, checking for it
/// last, unmounts what it made. A mount made before the cancel is there for the [`take_down`]
/// that follows it; one made after is undone by the script itself.
fn install_script(file: &str) -> String {
    let d = SYSTEM_STORE;
    let s = STAGE;
    format!(
        "fail() {{ echo \"xenon-ca: $1\"; rm -rf {s}/store; exit 1; }}; \
         undo() {{ umount {d}; fail \"$1\"; }}; \
         grep -q \" {d} \" /proc/mounts && fail already_mounted; \
         [ -f {s}/{file} ] || fail no_certificate; \
         ctx=$(ls -Zd {d} | cut -d\" \" -f1); [ -n \"$ctx\" ] || fail no_label; \
         rm -rf {s}/store; mkdir {s}/store || fail stage; \
         cp {d}/* {s}/store/ || fail stage; rm -f {s}/store/{file}; \
         n=$(( $(ls {s}/store | wc -l) + 1 )); [ \"$n\" -ge {min} ] || fail small_store; \
         mount -t tmpfs -o mode=755 {src} {d} || fail mount; \
         cp {s}/{file} {d}/{file} || undo copy; \
         cp {s}/store/* {d}/ || undo copy; \
         [ \"$(ls {d} | wc -l)\" = \"$n\" ] || undo count; \
         chown root:root {d}/* && chmod 644 {d}/* && chcon \"$ctx\" {d} {d}/* || undo label; \
         [ -f {s}/{file} ] || undo cancelled; \
         rm -rf {s}; echo \"xenon-ca: installed $n\"",
        min = MIN_STORE + 1,
        src = MOUNT_SOURCE,
    )
}

/// The root script that takes down our mounts: while the topmost mount on the store is ours, at
/// most [`MAX_UNMOUNTS`], then the staging directory. A mount someone else put on top is left,
/// and so is ours beneath it.
fn uninstall_script() -> String {
    let d = SYSTEM_STORE;
    format!(
        "top() {{ grep \" {d} \" /proc/mounts | tail -n 1 | cut -d\" \" -f1; }}; \
         i=0; while [ \"$(top)\" = {src} ]; do \
         [ $i -lt {max} ] || exit 3; umount {d} || exit 2; i=$((i+1)); done; \
         rm -rf {STAGE}; echo \"xenon-ca: removed $i\"",
        max = MAX_UNMOUNTS,
        src = MOUNT_SOURCE,
    )
}

/// The sources of the mounts on the store, bottom first, from `/proc/mounts`.
fn store_sources(mounts: &str) -> Vec<String> {
    mounts
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let source = fields.next()?;
            (fields.next() == Some(SYSTEM_STORE)).then(|| source.to_string())
        })
        .collect()
}

/// Whether a mount of ours is on the store, read as the shell user (no root needed).
async fn ours_mounted(adb_path: &str, serial: &str) -> Result<bool> {
    let mounts = adb(adb_path, serial, &["shell", "cat /proc/mounts"]).await?;
    Ok(store_sources(&mounts).iter().any(|s| s == MOUNT_SOURCE))
}

/// Mount the store with `cert_pem` added. `record` is called with the mount before anything is
/// changed on the device; on failure the device is left as it was (or taken down by
/// [`uninstall`], which the caller's restore runs).
pub async fn install<F, Fut>(
    adb_path: &str,
    serial: &str,
    root: Root,
    cert_pem: &str,
    cert_der: &[u8],
    record: F,
) -> Result<CaMount>
where
    F: FnOnce(CaMount) -> Fut,
    Fut: std::future::Future<Output = Result<()>>,
{
    let file = format!("{}.0", subject_hash_old(cert_der)?);
    let mount = CaMount {
        path: SYSTEM_STORE.into(),
        file: file.clone(),
    };
    let mut local = tempfile::Builder::new()
        .prefix("xenon-ca-")
        .suffix(".pem")
        .tempfile()?;
    std::io::Write::write_all(&mut local, cert_pem.as_bytes())?;
    let script = as_root(root, &install_script(&file))?;
    record(mount.clone()).await?;
    let pushed = async {
        adb(adb_path, serial, &["shell", &format!("mkdir -p {STAGE}")]).await?;
        adb(
            adb_path,
            serial,
            &[
                "push",
                &local.path().to_string_lossy(),
                &format!("{STAGE}/{file}"),
            ],
        )
        .await?;
        adb(adb_path, serial, &["shell", &script]).await
    }
    .await;
    drop(local);
    let installed = match pushed {
        Ok(out) if out.lines().any(|l| l.starts_with("xenon-ca: installed")) => Ok(()),
        Ok(out) => Err(anyhow!(
            "{}",
            out.lines()
                .find(|l| l.starts_with("xenon-ca:"))
                .unwrap_or("xenon-ca: no answer")
        )),
        Err(e) => Err(e),
    };
    if let Err(e) = installed {
        // A script that timed out may still be running on the device: tell it to stand down.
        if let Err(c) = cancel(adb_path, serial).await {
            warn!(serial, error = %c, "could not cancel the CA install on the device");
        }
        return Err(e);
    }
    info!(
        serial,
        file, "capture CA mounted on the emulator's trust store"
    );
    Ok(mount)
}

/// Withdraw the go-ahead of an install that may still be running on the device: remove the
/// pushed certificate, which the install script checks for last. Run before [`take_down`]
/// whenever an install did not answer `installed`.
pub async fn cancel(adb_path: &str, serial: &str) -> Result<()> {
    if !emulator_serial(serial) {
        return Ok(());
    }
    adb(adb_path, serial, &["shell", &format!("rm -f {STAGE}/*.0")])
        .await
        .context("removing the pushed CA certificate")?;
    // The shell user cannot remove what root staged under it; the next install or take-down does.
    let _ = adb(adb_path, serial, &["shell", &format!("rm -rf {STAGE}")]).await;
    Ok(())
}

/// Take our mount down. Done when no `xenon-ca` mount is on the store (a rebooted emulator has
/// none); otherwise needs root again, found the same way as for the install.
pub async fn uninstall(adb_path: &str, serial: &str, mount: &CaMount) -> Result<()> {
    if mount.path != SYSTEM_STORE || !valid_file(&mount.file) {
        // Not something this Node writes: drop the record rather than run it in a root shell.
        warn!(
            serial,
            path = mount.path,
            "ignoring an unrecognised CA mount record"
        );
        return Ok(());
    }
    take_down(adb_path, serial).await
}

/// Take down every `xenon-ca` mount on the store, recorded or not (a lost state file). Fails
/// while one remains: under someone else's mount, or not unmounted.
pub async fn take_down(adb_path: &str, serial: &str) -> Result<()> {
    if !emulator_serial(serial) || !ours_mounted(adb_path, serial).await? {
        return Ok(());
    }
    let root = probe(adb_path, serial)
        .await
        .map_err(|why| anyhow!("cannot take the CA mount down: {}", why.code()))?;
    adb(
        adb_path,
        serial,
        &["shell", &as_root(root, &uninstall_script())?],
    )
    .await
    .context("taking the CA mount down")?;
    if ours_mounted(adb_path, serial).await? {
        bail!("a {MOUNT_SOURCE} mount is still on the trust store");
    }
    info!(serial, "capture CA taken off the emulator's trust store");
    Ok(())
}

fn valid_file(file: &str) -> bool {
    file.len() == 10 && file.ends_with(".0") && file[..8].bytes().all(|b| b.is_ascii_hexdigit())
}

// ── subject_hash_old ────────────────────────────────────────────────────────────────────────────

/// One DER element: its tag, the whole element, its content, and what follows it.
struct Der<'a> {
    tag: u8,
    whole: &'a [u8],
    content: &'a [u8],
    rest: &'a [u8],
}

/// The DER element at the start of `buf`.
fn der_element(buf: &[u8]) -> Option<Der<'_>> {
    let tag = *buf.first()?;
    let first = *buf.get(1)?;
    let (len, head) = if first < 0x80 {
        (first as usize, 2)
    } else {
        let n = (first & 0x7f) as usize;
        if n == 0 || n > 4 {
            return None;
        }
        let mut len = 0usize;
        for i in 0..n {
            len = (len << 8) | *buf.get(2 + i)? as usize;
        }
        (len, 2 + n)
    };
    let end = head.checked_add(len)?;
    let whole = buf.get(..end)?;
    Some(Der {
        tag,
        whole,
        content: &whole[head..],
        rest: &buf[end..],
    })
}

/// OpenSSL's `x509 -subject_hash_old`, the name Android files a system CA under: MD5 of the
/// subject's DER as the certificate holds it, the first four bytes read little-endian.
pub fn subject_hash_old(cert_der: &[u8]) -> Result<String> {
    let bad = || anyhow!("not an X.509 certificate");
    let cert = der_element(cert_der).ok_or_else(bad)?.content;
    let mut rest = der_element(cert).ok_or_else(bad)?.content;
    // [0] version, when present; then serial, signature, issuer, validity, subject.
    if rest.first() == Some(&0xa0) {
        rest = der_element(rest).ok_or_else(bad)?.rest;
    }
    for _ in 0..4 {
        rest = der_element(rest).ok_or_else(bad)?.rest;
    }
    let subject = der_element(rest).ok_or_else(bad)?;
    if subject.tag != 0x30 {
        return Err(bad());
    }
    let digest = Md5::digest(subject.whole);
    Ok(format!(
        "{:08x}",
        u32::from_le_bytes([digest[0], digest[1], digest[2], digest[3]])
    ))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use base64::Engine as _;
    use std::path::PathBuf;

    /// An OpenSSL-made CA (`/CN=Xenon capture CA/O=Xenon`, the spike's), and what
    /// `openssl x509 -subject_hash_old` says for it.
    const OPENSSL_CA: &str = "-----BEGIN CERTIFICATE-----
MIIBnjCCAUOgAwIBAgIUOvH8l96uBJ4uXgdriNRdSD36pqgwCgYIKoZIzj0EAwIw
KzEZMBcGA1UEAwwQWGVub24gY2FwdHVyZSBDQTEOMAwGA1UECgwFWGVub24wHhcN
MjYxMTI5MTcyODQ3WhcNMjcxMTI5MTcyODQ3WjArMRkwFwYDVQQDDBBYZW5vbiBj
YXB0dXJlIENBMQ4wDAYDVQQKDAVYZW5vbjBZMBMGByqGSM49AgEGCCqGSM49AwEH
A0IABO3nOYbh7hYID/kyRT+6gnZkl60SD0BIy22UFTgQ7k5q+1MnElf+/UBXeUmX
oLjPtU6ovSeU0sfg7SK3+cS2j3CjRTBDMB0GA1UdDgQWBBQwz/TX6umBIqmCloeO
RCGOYCDv7zASBgNVHRMBAf8ECDAGAQH/AgEAMA4GA1UdDwEB/wQEAwIBhjAKBggq
hkjOPQQDAgNJADBGAiEAqq0G/stgAiA22sRy0eF2iBAHtsyI4KxRCgFY+ogS6JoC
IQDVSMKI3tUuLsBnCsH/ovQtRuSrZJqYXNo7lxhLhDFv8w==
-----END CERTIFICATE-----
";
    const OPENSSL_HASH: &str = "409489f0";

    fn der_of(pem: &str) -> Vec<u8> {
        let body: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
        base64::engine::general_purpose::STANDARD
            .decode(body)
            .unwrap()
    }

    #[test]
    fn hashes_a_subject_as_openssl_does() {
        assert_eq!(subject_hash_old(&der_of(OPENSSL_CA)).unwrap(), OPENSSL_HASH);
        assert!(subject_hash_old(b"\x30\x03\x02\x01\x01").is_err());
        assert!(subject_hash_old(&[]).is_err());
    }

    #[test]
    fn only_adb_emulator_serials_are_emulators() {
        assert!(emulator_serial("emulator-5554"));
        assert!(!emulator_serial("emulator-"));
        assert!(!emulator_serial("emulator-55a4"));
        assert!(!emulator_serial("381103b720057ece"));
        assert!(!emulator_serial("192.168.1.5:5555"));
    }

    #[test]
    fn the_capability_follows_the_attach_probe() {
        note("emulator-5900", true);
        assert!(supported("emulator-5900"));
        note("emulator-5900", false);
        assert!(!supported("emulator-5900"));
        note("emulator-5900", true);
        forget("emulator-5900");
        assert!(!supported("emulator-5900"));
    }

    #[test]
    fn scripts_quote_safely_and_refuse_partial_stores() {
        let install = install_script("409489f0.0");
        let uninstall = uninstall_script();
        for s in [&install, &uninstall] {
            assert!(!s.contains('\''), "{s}");
        }
        // Every step after the mount undoes it.
        let after_mount = install
            .split("mount -t tmpfs -o mode=755 xenon-ca ")
            .nth(1)
            .unwrap();
        assert_eq!(after_mount.matches("|| undo").count(), 5);
        // The last check before it answers: a cancelled install undoes its own mount.
        let cancelled = after_mount
            .find("[ -f /data/local/tmp/xenon-ca/409489f0.0 ] || undo cancelled")
            .unwrap();
        assert!(!after_mount[cancelled..].contains("cp "));
        assert!(after_mount[cancelled..].contains("installed"));
        // Our file is the first thing in the tmpfs, so a half-built mount is recognisably ours.
        let first_copy = after_mount.find("cp ").unwrap();
        assert!(after_mount[first_copy..].starts_with("cp /data/local/tmp/xenon-ca/409489f0.0"));
        assert!(install.contains("already_mounted"));
        assert_eq!(as_root(Root::Su, "id").unwrap(), "su 0 sh -c 'id'");
        assert_eq!(as_root(Root::Adbd, "id").unwrap(), "sh -c 'id'");
        assert!(as_root(Root::Su, "echo 'x'").is_err());
        // Only while the topmost mount on the store is ours.
        assert!(uninstall.contains("tail -n 1"));
        assert!(uninstall.contains("= xenon-ca ]"));
        assert!(valid_file("409489f0.0"));
        assert!(!valid_file("../x.0"));
    }

    /// A fake adb: answers getprop, the emulator console (unless `no_console`), `id -u` as the
    /// shell user (or root with `adbd_root`), `su 0 id -u` only with `su`, and keeps the store's
    /// mounts in a file, one source per line, topmost last.
    pub(crate) struct FakeAdb {
        pub dir: tempfile::TempDir,
        pub path: PathBuf,
    }

    /// The emulator console each fake adb's device has (keyed by the fake's path); a real adb has
    /// no entry and asks the real console.
    static FAKE_CONSOLES: Mutex<Vec<(String, bool)>> = Mutex::new(Vec::new());

    fn set_fake_console(adb: &str, answers: bool) {
        let mut all = FAKE_CONSOLES.lock().unwrap();
        all.retain(|(a, _)| a != adb);
        all.push((adb.to_string(), answers));
    }

    pub(super) fn fake_console(adb: &str) -> Option<bool> {
        FAKE_CONSOLES
            .lock()
            .unwrap()
            .iter()
            .find(|(a, _)| a == adb)
            .map(|(_, answers)| *answers)
    }

    /// What the fake's install script does.
    #[derive(Clone, Copy)]
    pub(crate) enum Install {
        Ok,
        Fails,
        LeavesAMount,
        /// Mounts at once, then never answers.
        Hangs,
        /// Answers nothing for long, and mounts a second in, as a script the killed client
        /// left running would: then, like the real script, undoes it when the pushed
        /// certificate is gone.
        MountsLate,
    }

    impl FakeAdb {
        pub fn new(sdk: u32, su: bool, adbd_root: bool, install: Install) -> FakeAdb {
            let dir = tempfile::tempdir().unwrap();
            let log = dir.path().join("calls.log");
            let mounts = dir.path().join("mounts");
            let flags = dir.path();
            let script = format!(
                r#"#!/bin/sh
echo "$@" >> "{log}"
shift 2
case "$*" in
  "shell getprop ro.kernel.qemu") echo 1 ;;
  "shell getprop ro.boot.qemu") echo 1 ;;
  "shell getprop ro.build.version.sdk") echo {sdk} ;;
  "shell id -u") {adbd} ;;
  "shell su 0 id -u") {su} ;;
  "shell cat /proc/mounts")
     echo "/dev/block/dm-0 / ext4 ro 0 0"
     if [ -f "{mounts}" ]; then
       while read src; do echo "$src /system/etc/security/cacerts tmpfs rw,seclabel 0 0"; done < "{mounts}"
     fi ;;
  shell\ mkdir*) ;;
  shell\ rm\ *) rm -f "{flags}/cert" ;;
  push*) touch "{flags}/cert" ;;
  reverse*) ;;
  "shell settings get global http_proxy") echo null ;;
  shell\ settings\ put*) ;;
  *"mount -t tmpfs"*) {install} ;;
  *umount*)
     i=0
     if [ ! -f "{flags}/stuck" ]; then
       while [ -s "{mounts}" ] && [ "$(tail -n 1 "{mounts}")" = xenon-ca ]; do
         n=$(wc -l < "{mounts}"); head -n $((n - 1)) "{mounts}" > "{mounts}.tmp"; mv "{mounts}.tmp" "{mounts}"
         i=$((i+1))
       done
     fi
     echo "xenon-ca: removed $i" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
"#,
                log = log.display(),
                mounts = mounts.display(),
                flags = flags.display(),
                adbd = if adbd_root { "echo 0" } else { "echo 2000" },
                su = if su {
                    "echo 0"
                } else {
                    "echo 'su: inaccessible or not found' >&2; exit 127"
                },
                install = match install {
                    Install::Ok => format!(
                        "echo xenon-ca >> \"{}\"; echo \"xenon-ca: installed 140\"",
                        mounts.display()
                    ),
                    Install::Fails => "echo \"xenon-ca: count\"; exit 1".to_string(),
                    // The script's own undo failed (or it was killed): a mount is left.
                    Install::LeavesAMount => format!(
                        "echo xenon-ca >> \"{}\"; echo \"xenon-ca: count\"; exit 1",
                        mounts.display()
                    ),
                    Install::Hangs => format!(
                        "echo xenon-ca >> \"{}\"; sleep 5; echo \"xenon-ca: installed 140\"",
                        mounts.display()
                    ),
                    Install::MountsLate => format!(
                        "( sleep 1; echo xenon-ca >> \"{m}\"; \
                           if [ ! -f \"{f}/cert\" ]; then \
                             n=$(wc -l < \"{m}\"); head -n $((n - 1)) \"{m}\" > \"{m}.tmp\"; mv \"{m}.tmp\" \"{m}\"; \
                           fi ) >/dev/null 2>&1 & \
                         sleep 5; echo \"xenon-ca: installed 140\"",
                        m = mounts.display(),
                        f = flags.display(),
                    ),
                },
            );
            let path = dir.path().join("adb");
            crate::test_support::write_script(&path, &script);
            set_fake_console(&path.to_string_lossy(), true);
            FakeAdb { dir, path }
        }

        pub fn adb(&self) -> String {
            self.path.to_string_lossy().into_owned()
        }

        pub fn calls(&self) -> String {
            std::fs::read_to_string(self.dir.path().join("calls.log")).unwrap_or_default()
        }

        /// The store's mount sources, bottom first.
        pub fn mounts(&self) -> Vec<String> {
            std::fs::read_to_string(self.dir.path().join("mounts"))
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .collect()
        }

        pub fn is_mounted(&self) -> bool {
            self.mounts().iter().any(|m| m == MOUNT_SOURCE)
        }

        /// Whether anything asked adb to restart adbd as root or remount `/system`.
        pub fn touched_adbd(&self) -> bool {
            self.calls().lines().any(|l| {
                let args: Vec<&str> = l.split_whitespace().collect();
                matches!(
                    args.get(2),
                    Some(&"root") | Some(&"remount") | Some(&"unroot")
                )
            })
        }

        /// Put mounts on the store, bottom first (`xenon-ca` is ours: a crashed session's).
        pub fn stack(&self, sources: &[&str]) {
            let mut text = sources.join("\n");
            text.push('\n');
            std::fs::write(self.dir.path().join("mounts"), text).unwrap();
        }

        /// As if our tmpfs were already there (a crashed session's).
        pub fn mount(&self) {
            self.stack(&[MOUNT_SOURCE]);
        }

        /// `umount` succeeds without unmounting anything.
        pub fn stuck(&self) {
            std::fs::write(self.dir.path().join("stuck"), b"").unwrap();
        }

        /// The device does not answer as an emulator console.
        pub fn no_console(&self) {
            set_fake_console(&self.adb(), false);
        }
    }

    #[tokio::test]
    async fn probes_root_without_restarting_adbd() {
        let su = FakeAdb::new(33, true, false, Install::Ok);
        assert_eq!(probe(&su.adb(), "emulator-5554").await, Ok(Root::Su));
        let adbd = FakeAdb::new(30, false, true, Install::Ok);
        assert_eq!(probe(&adbd.adb(), "emulator-5554").await, Ok(Root::Adbd));
        let none = FakeAdb::new(33, false, false, Install::Ok);
        assert_eq!(
            probe(&none.adb(), "emulator-5554").await,
            Err(NotInstalled::NoRoot)
        );
        let api34 = FakeAdb::new(34, true, false, Install::Ok);
        assert_eq!(
            probe(&api34.adb(), "emulator-5554").await,
            Err(NotInstalled::Android14)
        );
        for fake in [&su, &adbd, &none, &api34] {
            assert!(!fake.touched_adbd(), "{}", fake.calls());
        }
        // API 34 is refused before anything runs as root.
        assert!(!api34.calls().contains("id -u"));
    }

    #[tokio::test]
    async fn an_emulator_serial_without_a_console_is_not_an_emulator() {
        let fake = FakeAdb::new(33, true, false, Install::Ok);
        fake.no_console();
        assert_eq!(
            probe(&fake.adb(), "emulator-5554").await,
            Err(NotInstalled::RealDevice)
        );
        assert!(!fake.calls().contains("getprop"));
        assert!(!fake.calls().contains("su 0"));
    }

    #[tokio::test]
    async fn takes_down_only_its_own_topmost_mounts() {
        // Someone else's mount on top of ours: neither is touched, and the Node says so.
        let fake = FakeAdb::new(33, true, false, Install::Ok);
        fake.stack(&[MOUNT_SOURCE, "tmpfs"]);
        let err = take_down(&fake.adb(), "emulator-5554").await.unwrap_err();
        assert!(
            format!("{err:#}").contains("still on the trust store"),
            "{err:#}"
        );
        assert_eq!(fake.mounts(), vec![MOUNT_SOURCE, "tmpfs"]);
        // Ours on top of someone else's: only ours goes.
        let fake = FakeAdb::new(33, true, false, Install::Ok);
        fake.stack(&["tmpfs", MOUNT_SOURCE, MOUNT_SOURCE]);
        take_down(&fake.adb(), "emulator-5554").await.unwrap();
        assert_eq!(fake.mounts(), vec!["tmpfs"]);
        // Someone else's alone: nothing runs as root at all.
        let fake = FakeAdb::new(33, true, false, Install::Ok);
        fake.stack(&["tmpfs"]);
        take_down(&fake.adb(), "emulator-5554").await.unwrap();
        assert!(!fake.calls().contains("su 0 sh"));
    }

    #[tokio::test]
    async fn the_attach_probe_runs_in_the_background_and_wakes_the_inventory() {
        let fake = FakeAdb::new(33, true, false, Install::Ok);
        let (tx, mut rx) = tokio::sync::watch::channel(0u8);
        let tx = std::sync::Arc::new(tx);
        rx.borrow_and_update();
        let handle = spawn_attach_probe(&fake.adb(), "emulator-5920", tx.clone()).unwrap();
        handle.await.unwrap();
        assert!(supported("emulator-5920"));
        assert!(rx.has_changed().unwrap(), "the device is stamped again");
        forget("emulator-5920");
        // A phone's serial starts nothing.
        assert!(spawn_attach_probe(&fake.adb(), "381103b720057ece", tx).is_none());
    }

    #[tokio::test]
    async fn a_mount_that_did_not_come_down_is_an_error() {
        let fake = FakeAdb::new(33, true, false, Install::Ok);
        fake.mount();
        fake.stuck();
        let err = take_down(&fake.adb(), "emulator-5554").await.unwrap_err();
        assert!(
            format!("{err:#}").contains("still on the trust store"),
            "{err:#}"
        );
        assert!(fake.is_mounted());
    }

    #[tokio::test]
    async fn a_real_phone_is_never_probed() {
        let fake = FakeAdb::new(33, true, false, Install::Ok);
        assert_eq!(
            probe(&fake.adb(), "381103b720057ece").await,
            Err(NotInstalled::RealDevice)
        );
        probe_on_attach(&fake.adb(), "381103b720057ece").await;
        assert_eq!(fake.calls(), "");
        assert!(!supported("381103b720057ece"));
    }

    #[tokio::test]
    async fn installs_records_first_and_takes_it_down() {
        let fake = FakeAdb::new(33, true, false, Install::Ok);
        let der = der_of(OPENSSL_CA);
        let recorded = std::sync::Arc::new(Mutex::new(None));
        let r = recorded.clone();
        let fake_ref = &fake;
        let mount = install(
            &fake.adb(),
            "emulator-5554",
            Root::Su,
            OPENSSL_CA,
            &der,
            |m| async move {
                // Recorded before the device is touched.
                assert!(!fake_ref.calls().contains("push"));
                *r.lock().unwrap() = Some(m);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(mount.file, "409489f0.0");
        assert_eq!(recorded.lock().unwrap().as_ref(), Some(&mount));
        assert!(fake.is_mounted());
        assert!(fake.calls().contains("su 0 sh -c"));
        uninstall(&fake.adb(), "emulator-5554", &mount)
            .await
            .unwrap();
        assert!(!fake.is_mounted());
        // Not mounted any more (or the emulator rebooted): nothing runs as root.
        let before = fake.calls().matches("umount").count();
        uninstall(&fake.adb(), "emulator-5554", &mount)
            .await
            .unwrap();
        assert_eq!(fake.calls().matches("umount").count(), before);
    }

    #[tokio::test]
    async fn a_failed_install_leaves_nothing_mounted() {
        let fake = FakeAdb::new(33, true, false, Install::Fails);
        let der = der_of(OPENSSL_CA);
        let err = install(
            &fake.adb(),
            "emulator-5554",
            Root::Su,
            OPENSSL_CA,
            &der,
            |_| async { Ok(()) },
        )
        .await
        .unwrap_err();
        assert!(format!("{err:#}").contains("count"), "{err:#}");
        assert!(!fake.is_mounted());
        // The go-ahead is withdrawn too.
        assert!(!fake.dir.path().join("cert").exists());
    }

    /// On a real emulator with root, end to end with the Node's own CA: a process trusting the
    /// system store accepts a leaf it signed once the CA is in, and refuses it again once it is
    /// out. `XENON_TEST_EMULATOR=emulator-5554 XENON_TEST_TLS_PROBE_DEX=<spikes/emulator-ca
    /// classes.dex> cargo test -p xenon-node --lib real_emulator -- --ignored`
    #[tokio::test]
    #[ignore = "needs a rooted Android emulator"]
    async fn real_emulator_trusts_the_node_ca_until_it_is_taken_down() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let serial = std::env::var("XENON_TEST_EMULATOR").expect("XENON_TEST_EMULATOR");
        let dex = std::env::var("XENON_TEST_TLS_PROBE_DEX").expect("XENON_TEST_TLS_PROBE_DEX");
        let adb_path = std::env::var("XENON_ADB").unwrap_or_else(|_| "adb".into());
        let dir = tempfile::tempdir().unwrap();
        let ca = crate::capture::CaptureCa::load_or_create(&dir.path().join("node.json")).unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(ca.server_config("localhost").unwrap());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    if let Ok(mut tls) = acceptor.accept(tcp).await {
                        let mut buf = [0u8; 2048];
                        let _ = tls.read(&mut buf).await;
                        let _ = tls
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                            .await;
                        let _ = tls.shutdown().await;
                    }
                });
            }
        });
        let spec = format!("tcp:{port}");
        adb(&adb_path, &serial, &["reverse", &spec, &spec])
            .await
            .unwrap();
        adb(
            &adb_path,
            &serial,
            &["push", &dex, "/data/local/tmp/xenon-probe.dex"],
        )
        .await
        .unwrap();
        let probe_tls = || {
            let (adb_path, serial) = (adb_path.clone(), serial.clone());
            async move {
                adb(
                    &adb_path,
                    &serial,
                    &[
                        "shell",
                        &format!("CLASSPATH=/data/local/tmp/xenon-probe.dex app_process / TlsProbe https://localhost:{port}/"),
                    ],
                )
                .await
                .unwrap()
            }
        };
        assert!(
            probe_tls().await.starts_with("FAIL"),
            "trusted before the install"
        );
        let adbd = adb(&adb_path, &serial, &["shell", "pidof adbd"])
            .await
            .unwrap();
        // Through the Node's own path: recorded in the tunnel's records, put back by its restore.
        let records = dir.path().join("node.net.json");
        let network = crate::net_tunnel::Network::new(
            adb_path.clone(),
            records.clone(),
            crate::net_tunnel::DEFAULT_DEVICE_PROXY_PORT,
        );
        let answer = network.install_ca(&serial, &ca, true).await.answer;
        assert_eq!(
            answer.ca,
            xenon_proto::CaptureCaStatus::Installed,
            "{answer:?}"
        );
        let file = format!("{}.0", subject_hash_old(ca.cert_der()).unwrap());
        assert!(std::fs::read_to_string(&records).unwrap().contains(&file));
        let listed = adb(
            &adb_path,
            &serial,
            &["shell", &format!("ls {SYSTEM_STORE}/{file}")],
        )
        .await
        .unwrap();
        assert!(listed.ends_with(&file));
        let count = |path: &'static str| {
            let (adb_path, serial) = (adb_path.clone(), serial.clone());
            async move {
                adb(
                    &adb_path,
                    &serial,
                    &["shell", &format!("ls {path} | wc -l")],
                )
                .await
                .unwrap()
            }
        };
        let with_ours = count(SYSTEM_STORE).await;
        let trusted = probe_tls().await;
        network.restore_device(&serial).await.unwrap();
        let after = probe_tls().await;
        let without = count(SYSTEM_STORE).await;
        assert_eq!(
            with_ours.parse::<usize>().unwrap(),
            without.parse::<usize>().unwrap() + 1
        );
        assert!(!std::fs::read_to_string(&records)
            .unwrap()
            .contains("ca_mount"));
        let _ = adb(&adb_path, &serial, &["reverse", "--remove", &spec]).await;
        let _ = adb(
            &adb_path,
            &serial,
            &["shell", "rm -f /data/local/tmp/xenon-probe.dex"],
        )
        .await;
        assert_eq!(trusted, "OK 200");
        assert!(after.starts_with("FAIL"), "{after}");
        assert!(!ours_mounted(&adb_path, &serial).await.unwrap());
        assert_eq!(
            adb(&adb_path, &serial, &["shell", "pidof adbd"])
                .await
                .unwrap(),
            adbd,
            "adbd was restarted"
        );
    }
}
