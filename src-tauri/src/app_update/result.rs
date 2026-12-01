//! A receipt is written before installation, and is shown only by the matching
//! new executable. An interrupted or rejected installation cannot report success.
use super::{cache_directory, issue, Result};
use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf};
use tauri_plugin_updater::Update;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateResult {
    pub id: String,
    pub previous_version: String,
    pub version: String,
    pub notes: String,
}
fn path() -> Result<PathBuf> {
    Ok(cache_directory()?.join("pending-result.json"))
}
pub fn prepare(update: &Update) -> Result<()> {
    let result = UpdateResult {
        id: uuid::Uuid::new_v4().to_string(),
        previous_version: env!("CARGO_PKG_VERSION").into(),
        version: update.version.clone(),
        notes: update
            .body
            .clone()
            .unwrap_or_default()
            .chars()
            .take(16000)
            .collect(),
    };
    crate::app_settings::atomic_write(
        &path()?,
        &serde_json::to_vec(&result).map_err(|_| issue("无法保存更新结果。"))?,
    )
}
pub fn read() -> Result<Option<UpdateResult>> {
    if cfg!(debug_assertions) {
        return Ok(None);
    }
    let path = path()?;
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(issue("无法读取更新结果。")),
    };
    if bytes.len() > 128 * 1024 {
        return Err(issue("更新结果超出大小限制。"));
    }
    let result: UpdateResult =
        serde_json::from_slice(&bytes).map_err(|_| issue("更新结果格式无效。"))?;
    let current = semver::Version::parse(env!("CARGO_PKG_VERSION")).unwrap();
    let previous = semver::Version::parse(&result.previous_version)
        .map_err(|_| issue("更新结果版本无效。"))?;
    let target =
        semver::Version::parse(&result.version).map_err(|_| issue("更新结果版本无效。"))?;
    if current != target || current <= previous || uuid::Uuid::parse_str(&result.id).is_err() {
        return Ok(None);
    }
    Ok(Some(result))
}
pub fn acknowledge(id: &str) -> Result<()> {
    if read()?.is_some_and(|result| result.id == id) {
        fs::remove_file(path()?).map_err(|_| issue("无法保存已读状态，请重试。"))?;
    }
    Ok(())
}
pub fn clear_failed() {
    if let Ok(path) = path() {
        let _ = fs::remove_file(path);
    }
}

#[tauri::command]
pub fn app_update_result() -> Result<Option<UpdateResult>> {
    read()
}
#[tauri::command]
pub fn acknowledge_app_update(id: String) -> Result<()> {
    acknowledge(&id)
}
#[tauri::command]
pub fn open_app_release_notes() -> Result<()> {
    open_project_url("https://github.com/chuYL666/mijia-win/releases")
}
/// Feedback goes to the maintainer's mailbox; the app has no server of its own.
const FEEDBACK_MAIL: &str = "1290052077@qq.com";

#[tauri::command]
pub fn open_app_project(page: String) -> Result<()> {
    match page.as_str() {
        "github" => open_project_url("https://github.com/chuYL666/mijia-win"),
        "feedback" => open_feedback_mail(),
        _ => Err(issue("无效的项目链接。")),
    }
}
fn open_feedback_mail() -> Result<()> {
    let subject = encode_mail("米家Desktop 问题反馈");
    let body = encode_mail("问题描述：\n\n复现步骤：\n\n涉及的设备型号：\n\n应用版本：");
    crate::platform_paths::open_browser(&format!(
        "mailto:{FEEDBACK_MAIL}?subject={subject}&body={body}"
    ))
    .map_err(|_| issue("系统没有找到可用的邮件客户端，请把问题发到 1290052077@qq.com。"))
}
/// `mailto` needs ASCII: every non-unreserved byte becomes %XX, line breaks too.
fn encode_mail(text: &str) -> String {
    let mut out = String::new();
    for byte in text.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(*byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}
fn open_project_url(url: &str) -> Result<()> {
    crate::platform_paths::open_browser(url).map_err(|_| issue("无法打开更新日志。"))
}
