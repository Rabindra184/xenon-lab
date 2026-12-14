//! Which real Android phones were set up with the capture CA, at `<state>.android-capture.json`
//! (0600). Written by the setup command and read when a capture starts, so a phone whose user
//! store lacks the CA is told so instead of failing every TLS handshake.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::emulator_ca::emulator_serial;
use crate::ios_proxy::lock_file;

#[derive(Debug, Serialize, Deserialize)]
struct PhoneRecord {
    ca_sha256: String,
    set_up_at: String,
}

pub fn records_path(state_path: &Path) -> PathBuf {
    state_path.with_extension("android-capture.json")
}

/// Lowercase hex SHA-256 of the CA's DER, the fingerprint a phone's record is matched against.
pub fn ca_sha256(der: &[u8]) -> String {
    Sha256::digest(der)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// A file that does not parse is an error, never an empty map: the caller must not overwrite
/// records it could not read.
fn read(path: &Path) -> Result<BTreeMap<String, PhoneRecord>> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .with_context(|| format!("{} is not readable as records", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
    }
}

pub fn record(path: &Path, serial: &str, ca_sha256: &str, at: SystemTime) -> Result<()> {
    let _lock = lock_file(path)?;
    let mut phones = read(path)?;
    phones.insert(
        serial.to_string(),
        PhoneRecord {
            ca_sha256: ca_sha256.to_string(),
            set_up_at: DateTime::<Utc>::from(at).to_rfc3339(),
        },
    );
    let bytes = serde_json::to_vec_pretty(&phones)?;
    // A temp file renamed over the record, so a reader never sees half a write.
    let tmp = path.with_extension("json.tmp");
    // A stale temp file would keep its own mode through the open below; 0600 holds only for a new one.
    let _ = std::fs::remove_file(&tmp);
    let mut options = std::fs::OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    {
        use std::io::Write;
        let mut file = options
            .open(&tmp)
            .with_context(|| format!("writing {}", tmp.display()))?;
        file.write_all(&bytes)
            .with_context(|| format!("writing {}", tmp.display()))?;
        file.sync_all().ok();
    }
    std::fs::rename(&tmp, path).with_context(|| format!("replacing {}", path.display()))?;
    Ok(())
}

/// What the records say of a phone against the Node's current CA.
#[derive(Debug, PartialEq, Eq)]
pub enum SetUp {
    Yes,
    No,
    /// Set up for a CA the Node no longer has: the person must run the setup again.
    OtherCa,
}

pub fn is_set_up(path: &Path, serial: &str, ca_sha256: &str) -> Result<SetUp> {
    Ok(match read(path)?.get(serial) {
        None => SetUp::No,
        Some(phone) if phone.ca_sha256 == ca_sha256 => SetUp::Yes,
        Some(_) => SetUp::OtherCa,
    })
}

/// Where the phone's Install-a-certificate picker finds the CA.
const PHONE_CA_PATH: &str = "/sdcard/Download/xenon-capture-ca.crt";
const ADB_TIMEOUT: Duration = Duration::from_secs(30);

/// What adb answered: its exit status, and stdout and stderr each trimmed. stdout alone is
/// the answer to a query (adb prints its daemon banner on stderr); both make an error's text.
struct AdbOut {
    ok: bool,
    stdout: String,
    stderr: String,
}

impl AdbOut {
    fn text(&self) -> String {
        format!("{}\n{}", self.stdout, self.stderr)
            .trim()
            .to_string()
    }
}

async fn adb_run(adb: &str, args: &[&str]) -> Result<AdbOut> {
    let output = tokio::time::timeout(
        ADB_TIMEOUT,
        tokio::process::Command::new(adb)
            .args(args)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .with_context(|| format!("adb {} timed out", args.join(" ")))?
    .with_context(|| format!("running {adb}"))?;
    Ok(AdbOut {
        ok: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).trim().to_string(),
        stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
    })
}

/// Set a real Android phone up to trust the Node's capture CA as a user certificate: push it,
/// open the security settings, record the phone; the steps to print. Nothing is recorded unless
/// the CA reached the phone.
pub async fn run_setup(adb: &str, state_path: &Path, serial: &str) -> Result<String> {
    if emulator_serial(serial) {
        anyhow::bail!(
            "an emulator gets the CA in its system store for each capturing session; no setup needed"
        );
    }
    let pem_path = state_path.with_extension("capture-ca.pem");
    let pem = match std::fs::read_to_string(&pem_path) {
        Ok(pem) => pem,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            anyhow::bail!(
                "no capture CA for the Node state {}: start the Node once first, or set XENON_NODE_STATE (or XENON_NODE_NAME) as the Node has it",
                state_path.display()
            )
        }
        Err(e) => return Err(e).with_context(|| format!("reading {}", pem_path.display())),
    };
    // The record is matched against the DER the Node hashes at a session's start, not the text.
    use rustls::pki_types::{pem::PemObject, CertificateDer};
    let der = CertificateDer::from_pem_slice(pem.as_bytes())
        .with_context(|| format!("{} holds no certificate", pem_path.display()))?;

    let state = adb_run(adb, &["-s", serial, "get-state"]).await?;
    if state.stdout != "device" {
        let state = state.text();
        anyhow::bail!("adb says {state:?} for {serial}; it must be attached and authorised");
    }
    let pem_arg = pem_path.to_string_lossy();
    let pushed = adb_run(adb, &["-s", serial, "push", &pem_arg, PHONE_CA_PATH]).await?;
    if !pushed.ok {
        anyhow::bail!("could not push the CA to {serial}: {}", pushed.text());
    }
    // Samsung's certificate picker lists only files the media index has seen, and a file pushed
    // over adb is not indexed until something asks; without this it shows "No files". Best
    // effort: a phone that ignores the broadcast still finds the file through another picker.
    let scan_uri = format!("file://{PHONE_CA_PATH}");
    let scanned = adb_run(
        adb,
        &[
            "-s",
            serial,
            "shell",
            "am",
            "broadcast",
            "-a",
            "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
            "-d",
            &scan_uri,
        ],
    )
    .await;
    // Some phones exit 0 with "Error: Activity not started", so the words count as well.
    let settings = match adb_run(
        adb,
        &[
            "-s",
            serial,
            "shell",
            "am",
            "start",
            "-a",
            "android.settings.SECURITY_SETTINGS",
        ],
    )
    .await
    {
        Ok(out) if out.ok && !out.text().contains("Error") => None,
        Ok(out) => Some(out.text()),
        Err(e) => Some(format!("{e:#}")),
    };
    record(
        &records_path(state_path),
        serial,
        &ca_sha256(der.as_ref()),
        SystemTime::now(),
    )?;

    let mut text = format!("Pushed the capture CA to {serial} as Download/xenon-capture-ca.crt.\n");
    if !matches!(&scanned, Ok(out) if out.ok) {
        text.push_str(
            "The phone may not list the file yet; see step 4 if its picker shows no files.\n",
        );
    }
    match settings {
        None => text.push_str("The phone's security settings are open.\n"),
        Some(why) => text.push_str(&format!(
            "Could not open the phone's security settings ({}); open them yourself.\n",
            why.lines().next().unwrap_or("no reason given")
        )),
    }
    text.push_str(STEPS);
    Ok(text)
}

const STEPS: &str = r#"
On the phone:
  1. Settings > Security (Samsung: Biometrics and security > Other security settings).
  2. Install from device storage (or Encryption & credentials > Install a certificate).
  3. CA certificate (accept the warning).
  4. Pick Download/xenon-capture-ca.crt. The phone may ask for your screen lock first. If the
     picker shows no files, open Download from its menu, or browse to it in the Files app.

Then open Chrome through a capturing session to check: its HTTPS shows in the live view and the HAR.

Chrome trusts a user CA; an app only does when its debug build opts in. For an app of yours, add
this as res/xml/network_security_config.xml and name it with android:networkSecurityConfig on
<application>; release builds stay unchanged:

<network-security-config>
  <debug-overrides>
    <trust-anchors>
      <certificates src="user" />
    </trust-anchors>
  </debug-overrides>
</network-security-config>

Run this again whenever the Node's capture CA changes. Once set up, a capturing session's start
answers reason user_ca for this phone.
"#;

#[cfg(test)]
mod tests {
    use super::*;

    fn file() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = records_path(&dir.path().join("node.json"));
        (dir, path)
    }

    #[test]
    fn records_a_phone_and_finds_it_with_the_same_ca() {
        let (_dir, path) = file();
        record(&path, "A1", "abc", SystemTime::now()).unwrap();
        assert_eq!(is_set_up(&path, "A1", "abc").unwrap(), SetUp::Yes);
        assert_eq!(is_set_up(&path, "B2", "abc").unwrap(), SetUp::No);
    }

    #[test]
    fn a_phone_set_up_for_another_ca_is_told_apart_from_an_unknown_one() {
        let (_dir, path) = file();
        record(&path, "A1", "abc", SystemTime::now()).unwrap();
        assert_eq!(is_set_up(&path, "A1", "other").unwrap(), SetUp::OtherCa);
        assert_eq!(is_set_up(&path, "B2", "other").unwrap(), SetUp::No);
    }

    #[test]
    fn keeps_every_phone() {
        let (_dir, path) = file();
        record(&path, "A1", "abc", SystemTime::now()).unwrap();
        record(&path, "B2", "def", SystemTime::now()).unwrap();
        assert_eq!(is_set_up(&path, "A1", "abc").unwrap(), SetUp::Yes);
        assert_eq!(is_set_up(&path, "B2", "def").unwrap(), SetUp::Yes);
    }

    #[cfg(unix)]
    #[test]
    fn writes_the_file_0600() {
        use std::os::unix::fs::PermissionsExt;
        let (_dir, path) = file();
        record(&path, "A1", "abc", SystemTime::now()).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn a_missing_file_is_not_set_up() {
        let (_dir, path) = file();
        assert_eq!(is_set_up(&path, "A1", "abc").unwrap(), SetUp::No);
    }

    #[test]
    fn an_unreadable_file_is_an_error_and_is_kept() {
        let (_dir, path) = file();
        std::fs::write(&path, "{").unwrap();
        assert!(record(&path, "A1", "abc", SystemTime::now()).is_err());
        assert!(is_set_up(&path, "A1", "abc").is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{");
    }

    #[test]
    fn hashes_the_der_as_lowercase_hex() {
        assert_eq!(
            ca_sha256(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    // A fake adb (a /bin/sh script, so these tests are unix only): logs its arguments to `log`, answers `get-state` from `state`, fails a push
    // when `push_fails` exists, and answers `am start` from `am_out` (exit 0, as real phones do).
    struct Fake {
        dir: tempfile::TempDir,
        adb: String,
        state_path: PathBuf,
    }

    impl Fake {
        fn new(state: &str, with_ca: bool) -> Fake {
            let dir = tempfile::tempdir().unwrap();
            let p = dir.path();
            std::fs::write(p.join("state"), state).unwrap();
            std::fs::write(p.join("am_out"), "Starting: Intent").unwrap();
            let script = format!(
                "#!/bin/sh\necho \"$*\" >> {d}/log\ncase \"$3\" in\n get-state) cat {d}/state;;\n push) if [ -e {d}/push_fails ]; then echo 'adb: error: no space' >&2; exit 1; fi;;\n shell) cat {d}/am_out;;\nesac\n",
                d = p.display()
            );
            let adb = p.join("adb");
            std::fs::write(&adb, script).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&adb, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            let state_path = p.join("node.json");
            if with_ca {
                let cert = rcgen::generate_simple_self_signed(vec!["x".to_string()]).unwrap();
                std::fs::write(state_path.with_extension("capture-ca.pem"), cert.cert.pem())
                    .unwrap();
            }
            Fake {
                adb: adb.to_string_lossy().into_owned(),
                dir,
                state_path,
            }
        }
        fn log(&self) -> String {
            std::fs::read_to_string(self.dir.path().join("log")).unwrap_or_default()
        }
        fn recorded(&self) -> bool {
            records_path(&self.state_path).exists()
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sets_up_a_phone() {
        let f = Fake::new("device", true);
        let text = run_setup(&f.adb, &f.state_path, "S9").await.unwrap();
        let pem = f.state_path.with_extension("capture-ca.pem");
        assert!(f.log().contains(&format!(
            "-s S9 push {} /sdcard/Download/xenon-capture-ca.crt",
            pem.display()
        )));
        assert!(f.log().contains(
            "-s S9 shell am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Download/xenon-capture-ca.crt"
        ));
        assert!(f
            .log()
            .contains("-s S9 shell am start -a android.settings.SECURITY_SETTINGS"));
        assert!(text.contains("xenon-capture-ca.crt"));
        assert!(text.contains("debug-overrides"));
        assert!(text.contains("user_ca"));
        // The record holds the DER's hash, the one the Node computes at a session's start.
        use rustls::pki_types::{pem::PemObject, CertificateDer};
        let der = CertificateDer::from_pem_slice(std::fs::read(&pem).unwrap().as_slice()).unwrap();
        assert_eq!(
            is_set_up(&records_path(&f.state_path), "S9", &ca_sha256(der.as_ref())).unwrap(),
            SetUp::Yes
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_daemon_banner_on_stderr_does_not_refuse_a_good_phone() {
        let f = Fake::new("device", true);
        // adb starting its server says so on stderr, ahead of the real answer on stdout.
        let script = std::fs::read_to_string(&f.adb).unwrap().replace(
            "get-state) cat",
            "get-state) echo '* daemon not running; starting now' >&2; cat",
        );
        std::fs::write(&f.adb, script).unwrap();
        run_setup(&f.adb, &f.state_path, "S9").await.unwrap();
        assert!(f.recorded());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_an_emulator() {
        let f = Fake::new("device", true);
        let e = run_setup(&f.adb, &f.state_path, "emulator-5554")
            .await
            .unwrap_err();
        assert!(e.to_string().contains("no setup needed"));
        assert_eq!(f.log(), "");
        assert!(!f.recorded());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_before_the_node_made_its_ca() {
        let f = Fake::new("device", false);
        let e = run_setup(&f.adb, &f.state_path, "S9").await.unwrap_err();
        let message = e.to_string();
        assert!(message.contains("start the Node once first"), "{message}");
        // Naming where it looked tells an operator who ran it outside the Node's environment.
        assert!(
            message.contains(&f.state_path.display().to_string()),
            "{message}"
        );
        assert!(message.contains("XENON_NODE_NAME"), "{message}");
        assert!(!f.recorded());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_an_unauthorized_phone() {
        let f = Fake::new("unauthorized", true);
        let e = run_setup(&f.adb, &f.state_path, "S9").await.unwrap_err();
        assert!(e.to_string().contains("unauthorized"));
        assert!(!f.log().contains("push"));
        assert!(!f.recorded());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_push_records_nothing() {
        let f = Fake::new("device", true);
        std::fs::write(f.dir.path().join("push_fails"), "").unwrap();
        let e = run_setup(&f.adb, &f.state_path, "S9").await.unwrap_err();
        assert!(e.to_string().contains("no space"));
        assert!(!f.recorded());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_media_scan_still_sets_up_and_says_where_to_look() {
        let f = Fake::new("device", true);
        let script = std::fs::read_to_string(&f.adb).unwrap().replace(
            " shell) cat",
            " shell) if [ \"$5\" = broadcast ]; then echo 'Security exception' >&2; exit 1; fi; cat",
        );
        std::fs::write(&f.adb, script).unwrap();
        let text = run_setup(&f.adb, &f.state_path, "S9").await.unwrap();
        assert!(text.contains("may not list the file yet"), "{text}");
        assert!(text.contains("open Download from its menu"), "{text}");
        assert!(f.recorded());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn settings_not_opening_still_sets_up() {
        let f = Fake::new("device", true);
        std::fs::write(
            f.dir.path().join("am_out"),
            "Error: Activity not started, unable to resolve Intent",
        )
        .unwrap();
        let text = run_setup(&f.adb, &f.state_path, "S9").await.unwrap();
        assert!(text.contains("Could not open the phone's security settings"));
        assert!(f.recorded());
    }
}
