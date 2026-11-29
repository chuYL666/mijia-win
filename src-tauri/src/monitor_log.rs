//! Append-only diagnostics for the camera wall.
//!
//! The wall has no on-screen place to explain why a stream died, so the only way
//! to tell "the device stopped sending" from "we tore the session down ourselves"
//! is a small log next to the app's other local state.

use std::io::Write;
use std::path::PathBuf;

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
