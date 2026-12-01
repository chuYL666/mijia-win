//! Append-only diagnostics for the camera wall.
//!
//! The wall has no on-screen place to explain why a stream died, so the only way
//! to tell "the device stopped sending" from "we tore the session down ourselves"
//! is a small log next to the app's other local state.

use std::io::Write;
use std::path::{Path, PathBuf};

const MAX_BYTES: u64 = 1_048_576;

fn path() -> Option<PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA")?;
    Some(
        PathBuf::from(base)
            .join("io.mijiadesktop.client")
            .join("logs")
            .join("monitor.log"),
    )
}

/// Xiaomi device ids are usually plain digits; model strings are a different
/// thing. Reject only malformed input so a valid numeric did is not refused.
pub fn valid_did(did: &str) -> bool {
    let did = did.trim();
    !did.is_empty()
        && did.len() <= 200
        && !did.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// Last lines for one camera, including the rotated file. The wall's "test"
/// button uses this to explain a black tile after the fact; it never filters on
/// a prefix of another did (`...18` must not match `...180`).
pub fn recent(did: &str, limit: usize) -> Vec<String> {
    let Some(path) = path() else { return Vec::new() };
    recent_from(&path, &path.with_extension("log.1"), did, limit)
}

fn recent_from(file: &Path, rotated: &Path, did: &str, limit: usize) -> Vec<String> {
    let needle = format!("did={did} ");
    let mut lines = Vec::new();
    // Current file first: within each file we walk backwards, so the first
    // match is the newest line overall; the rotated file supplies older ones.
    for path in [file, rotated] {
        let Ok(text) = std::fs::read_to_string(path) else { continue };
        for line in text.lines().rev() {
            if line.contains(&needle) {
                lines.push(line.to_owned());
                if lines.len() >= limit { return lines; }
            }
        }
    }
    lines
}

/// Appends one line. Every failure is swallowed: diagnostics must never be able
/// to break playback.
pub fn write(scope: &str, message: impl AsRef<str>) {
    let Some(path) = path() else { return };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > MAX_BYTES) {
        let _ = std::fs::rename(&path, path.with_extension("log.1"));
    }
    let stamp = chrono::Local::now().format("%m-%d %H:%M:%S%.3f");
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = writeln!(file, "{} {} {}", stamp, scope, message.as_ref());
    }
}

#[cfg(test)]
mod tests {
    use super::{recent_from, valid_did};

    #[test]
    fn numeric_device_ids_are_valid() {
        assert!(valid_did("1037602871"));
        assert!(valid_did(" 1037602871 "));
        assert!(valid_did("chuangmi.camera.81ac1"));
        assert!(!valid_did(""));
        assert!(!valid_did("   "));
        assert!(!valid_did("bad did"));
        assert!(!valid_did("x".repeat(201).as_str()));
    }

    #[test]
    fn recent_lines_are_scoped_to_one_did_and_include_the_rotated_file() {
        let dir = std::env::temp_dir().join(format!("mijia-log-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let current = dir.join("monitor.log");
        let rotated = dir.join("monitor.log.1");
        std::fs::write(&rotated, "11-30 10:00:00.000 cloud did=325009598 stage=key ok\n11-30 10:00:01.000 cloud did=325009599 stage=part ok\n").unwrap();
        std::fs::write(&current, "11-30 11:00:00.000 worker did=325009598 authenticated route=local\n11-30 11:00:01.000 worker did=3250095980 stalled\n").unwrap();
        let lines = recent_from(&current, &rotated, "325009598", 10);
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("authenticated"));
        assert!(lines[1].contains("stage=key"));
        assert!(recent_from(&current, &rotated, "325009598", 1).len() == 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
