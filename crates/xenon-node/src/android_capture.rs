//! Which real Android phones were set up with the capture CA, at `<state>.android-capture.json`
//! (0600). Written by the setup command and read when a capture starts, so a phone whose user
//! store lacks the CA is told so instead of failing every TLS handshake.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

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

pub fn is_set_up(path: &Path, serial: &str, ca_sha256: &str) -> Result<bool> {
    Ok(read(path)?
        .get(serial)
        .is_some_and(|phone| phone.ca_sha256 == ca_sha256))
}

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
        assert!(is_set_up(&path, "A1", "abc").unwrap());
        assert!(!is_set_up(&path, "A1", "other").unwrap());
        assert!(!is_set_up(&path, "B2", "abc").unwrap());
    }

    #[test]
    fn keeps_every_phone() {
        let (_dir, path) = file();
        record(&path, "A1", "abc", SystemTime::now()).unwrap();
        record(&path, "B2", "def", SystemTime::now()).unwrap();
        assert!(is_set_up(&path, "A1", "abc").unwrap());
        assert!(is_set_up(&path, "B2", "def").unwrap());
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
        assert!(!is_set_up(&path, "A1", "abc").unwrap());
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
}
