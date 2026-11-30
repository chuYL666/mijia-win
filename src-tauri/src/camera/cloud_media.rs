//! Authenticated cloud event assets. Store identifiers and signed URLs stay native.
use crate::{
    cloud::Cloud,
    error::{AppError, Result},
    models::Device,
};
use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use serde_json::json;
use std::{collections::HashMap, sync::{Arc, Mutex}};
use tokio::sync::{OnceCell, Semaphore};
use tokio_util::sync::CancellationToken;
const MAX_VIDEO: usize = 48 * 1024 * 1024;
/// Cloud playback failures used to surface as one opaque message. Every stage now
/// leaves a line in the media log, because "unrecognised format" covered a bad
/// playlist, a rejected key URL and a failed segment join alike.
fn note(did: &str, stage: &str, detail: impl std::fmt::Display) {
    crate::monitor_log::write("cloud", format!("did={did} stage={stage} {detail}"));
}
/// First lines of a playlist with signed query strings stripped.
fn brief(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let mut out = String::new();
    for line in text.lines().take(10) {
        let line = line.trim();
        let masked = match line.find('?') {
            Some(at) => format!("{}?…", &line[..at]),
            None => line.to_owned(),
        };
        if !out.is_empty() {
            out.push('|');
        }
        out.extend(masked.chars().take(120));
    }
    out
}
/// Path portion only, so a rejection names the spelling that was refused.
fn path_of(text: &str) -> String {
    url::Url::parse(text)
        .map(|url| url.path().to_owned())
        .unwrap_or_else(|_| "unparsable".to_owned())
}
/// Which playlist requirements hold, so a rejection names its own cause.
fn checks(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    [
        ("header", text.starts_with("#EXTM3U")),
        ("endlist", text.contains("#EXT-X-ENDLIST")),
        ("aes128", text.contains("METHOD=AES-128")),
        ("iv", text.contains("IV=0x")),
        ("extinf", text.contains("#EXTINF")),
        ("plain", text.lines().any(|l| !l.trim().is_empty() && !l.trim().starts_with('#'))),
    ]
    .iter()
    .map(|(name, ok)| if *ok { (*name).to_owned() } else { format!("NO-{name}") })
    .collect::<Vec<_>>()
    .join(" ")
}
#[derive(Serialize)]
pub struct Video {
    session: String,
    parts: Vec<f64>,
}

#[derive(Default)]
pub(crate) struct PlaybackSessions(Mutex<HashMap<String, Arc<Playback>>>);

pub(crate) struct Playback {
    owner: String,
    home: String,
    generation: u64,
    did: String,
    cloud: Arc<Cloud>,
    manifest: Manifest,
    /// Short clips play as one file. Handing the player several sources makes it
    /// swap `<video src>` at every boundary, and each swap blacks the picture for
    /// a frame or two — the "flicker every few seconds" of an event clip.
    single: bool,
    key: OnceCell<Vec<u8>>,
    closed: CancellationToken,
    requests: Mutex<[Option<(u32, CancellationToken)>; 2]>,
    slots: Arc<Semaphore>,
}

/// A clip this short is fetched in full before playback instead of streamed part
/// by part, so the whole event plays on one continuous source.
const SINGLE_PART_SECONDS: f64 = 30.;
const SINGLE_PART_SEGMENTS: usize = 6;

impl PlaybackSessions {
    pub(crate) fn open(
        &self, owner: String, home: String, generation: u64, did: String,
        cloud: Arc<Cloud>, manifest: Manifest,
    ) -> Result<Video> {
        let session = uuid::Uuid::new_v4().to_string();
        let mut sessions = self.0.lock().map_err(|_| AppError::stale())?;
        if sessions.len() >= 4 {
            return Err(AppError::new("cloudVideoBusy", "云录像连接繁忙，请重试。", true));
        }
        let total: f64 = manifest.durations.iter().sum();
        let single = manifest.segments.len() > 1
            && manifest.segments.len() <= SINGLE_PART_SEGMENTS
            && total <= SINGLE_PART_SECONDS;
        let parts = if single { vec![total] } else { manifest.durations.clone() };
        sessions.insert(session.clone(), Arc::new(Playback {
            owner, home, generation, did, cloud, manifest, single, key: OnceCell::new(),
            closed: CancellationToken::new(), requests: Mutex::new([None, None]),
            slots: Arc::new(Semaphore::new(2)),
        }));
        Ok(Video { session, parts })
    }

    pub(crate) fn get(
        &self, session: &str, owner: &str, home: &str, generation: u64, device: &Device,
        cloud: &Arc<Cloud>,
    ) -> Result<Arc<Playback>> {
        self.0.lock().map_err(|_| AppError::stale())?.get(session).filter(|playback|
            playback.owner == owner && playback.home == home && playback.generation == generation &&
            playback.did == device.control_did() && Arc::ptr_eq(&playback.cloud, cloud)
        ).cloned().ok_or_else(AppError::stale)
    }

    pub(crate) fn close(&self, owner: &str, session: &str) {
        let Ok(mut sessions) = self.0.lock() else { return };
        if sessions.get(session).is_some_and(|playback| playback.owner == owner) {
            if let Some(playback) = sessions.remove(session) { playback.closed.cancel(); }
        }
    }

    pub(crate) fn clear(&self) {
        if let Ok(mut sessions) = self.0.lock() {
            for (_, playback) in sessions.drain() { playback.closed.cancel(); }
        }
    }
}

impl Playback {
    pub(crate) async fn part(&self, device: &Device, index: usize, prefetch: bool, sequence: u32) -> Result<Vec<u8>> {
        let cancel = {
            let mut requests = self.requests.lock().map_err(|_| AppError::stale())?;
            let slot = &mut requests[usize::from(prefetch)];
            if slot.as_ref().is_some_and(|(latest, _)| *latest >= sequence) {
                return Err(AppError::stale());
            }
            let cancel = self.closed.child_token();
            if let Some((_, old)) = slot.replace((sequence, cancel.clone())) { old.cancel(); }
            cancel
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(AppError::stale()),
            result = async {
                let permit = self.slots.clone().acquire_owned().await.map_err(|_| AppError::stale())?;
                let key = self.key.get_or_try_init(|| self.manifest.key(&self.cloud, device)).await?;
                let bytes = if self.single {
                    // One file for the whole event: fetching every segment here keeps the
                    // player on a single source, so nothing blinks between segments.
                    self.manifest
                        .all(&self.cloud, device, index, key)
                        .await
                        .inspect_err(|error| note(&self.did, "all", format!("kind={} msg={}", error.kind, error.message)))?
                } else {
                    let bytes = self
                        .manifest
                        .part(&self.cloud, device, index, key)
                        .await
                        .inspect_err(|error| note(&self.did, "part", format!("index={index} kind={} msg={}", error.kind, error.message)))?;
                    let size = bytes.len();
                    let remux = tokio::task::spawn_blocking(move || {
                        let _permit = permit;
                        super::cloud_mp4::join(vec![bytes])
                    });
                    return match remux.await {
                        Ok(result) => result.inspect_err(|error| {
                            note(&self.did, "join", format!("index={index} bytes={size} kind={} msg={}", error.kind, error.message))
                        }),
                        Err(error) => {
                            note(&self.did, "join", format!("index={index} bytes={size} task failed {error}"));
                            Err(AppError::protocol())
                        }
                    };
                };
                drop(permit);
                Ok(bytes)
            } => result,
        }
    }
}
pub(crate) fn asset_url(
    region: &str,
    service: &str,
    device: &Device,
    text: &str,
    key: bool,
) -> Result<url::Url> {
    let url = url::Url::parse(text).map_err(|_| AppError::protocol())?;
    let host = if service == "mijia" {
        "app.processor.smartcamera.api.mijia.tech".to_owned()
    } else if region == "cn" {
        "app.processor.smartcamera.api.io.mi.com".to_owned()
    } else {
        format!("{region}.app.processor.smartcamera.api.io.mi.com")
    };
    // Segment files are not named consistently across models: most playlists point at
    // `/common/app/play/v1/video`, while some (cloud pan-tilt 2K among them) sign
    // `/common/app/play/v1/file.mp4`. Both come from the same playback endpoint, so the
    // allow-list has to name every known spelling instead of failing the whole clip
    // with "unrecognised data format".
    let paths: &[&str] = if key {
        &["/common/app/play/v1/key"]
    } else {
        &["/common/app/play/v1/video", "/common/app/play/v1/file.mp4"]
    };
    if url.scheme() != "https"
        || url.host_str() != Some(&host)
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !paths.contains(&url.path())
        || url
            .query_pairs()
            .find(|(k, _)| k == "did")
            .map(|(_, v)| v.to_string())
            .as_deref()
            != Some(device.control_did())
    {
        return Err(AppError::protocol());
    }
    Ok(url)
}
pub(crate) struct Manifest {
    key: String,
    iv: [u8; 16],
    segments: Vec<String>,
    durations: Vec<f64>,
}
fn manifest(bytes: &[u8]) -> Result<Manifest> {
    // A UTF-8 BOM in front of the header is harmless and must not read as a bad playlist.
    let text = std::str::from_utf8(bytes)
        .map_err(|_| AppError::protocol())?
        .trim_start_matches('\u{feff}');
    // `#EXT-X-ENDLIST` only marks the playlist as finished; every event clip is a
    // completed recording, and models that omit it were rejected outright before.
    if !text.starts_with("#EXTM3U") {
        return Err(AppError::protocol());
    }
    let mut key = None;
    let mut iv = None;
    let mut segments = Vec::new();
    let mut duration = 0.;
    let mut durations = Vec::new();
    for line in text.lines().map(str::trim) {
        if let Some(rest) = line.strip_prefix("#EXT-X-KEY:") {
            if key.is_some() || !rest.starts_with("METHOD=AES-128,") {
                return Err(AppError::protocol());
            }
            let key_start = rest.find("URI=\"").ok_or_else(AppError::protocol)? + 5;
            let end = rest[key_start..].find('"').ok_or_else(AppError::protocol)? + key_start;
            key = Some(rest[key_start..end].to_owned());
            let hex = rest
                .split(',')
                .find_map(|v| v.strip_prefix("IV=0x"))
                .filter(|v| v.len() == 32)
                .ok_or_else(AppError::protocol)?;
            let mut value = [0; 16];
            for (i, b) in value.iter_mut().enumerate() {
                *b = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16)
                    .map_err(|_| AppError::protocol())?;
            }
            iv = Some(value);
        } else if let Some(rest) = line.strip_prefix("#EXTINF:") {
            let value = rest
                .trim_end_matches(',')
                .parse::<f64>()
                .map_err(|_| AppError::protocol())?;
            if !value.is_finite() || value <= 0. {
                return Err(AppError::protocol());
            }
            duration += value;
            durations.push(value);
        } else if !line.is_empty() && !line.starts_with('#') {
            segments.push(line.to_owned());
        }
    }
    if durations.len() != segments.len()
        || segments.is_empty()
        || segments.len() > 100
        || !duration.is_finite()
        || duration <= 0.
        || duration > 600.
    {
        return Err(AppError::protocol());
    }
    Ok(Manifest {
        key: key.ok_or_else(AppError::protocol)?,
        iv: iv.ok_or_else(AppError::protocol)?,
        segments,
        durations,
    })
}
pub(crate) async fn prepare(cloud: &Cloud, device: &Device, date: &str, id: &str) -> Result<Manifest> {
    let did = device.control_did();
    let bytes = playlist(cloud, device, date, id)
        .await
        .inspect_err(|error| note(did, "playlist", format!("kind={} msg={}", error.kind, error.message)))?;
    note(did, "playlist", format!("date={date} id={id} bytes={} head={}", bytes.len(), brief(&bytes)));
    let manifest = manifest(&bytes).inspect_err(|error| {
        note(did, "manifest", format!("rejected kind={} {} head={}", error.kind, checks(&bytes), brief(&bytes)));
    })?;
    note(did, "manifest", format!(
        "segments={} seconds={:.1} key={}",
        manifest.segments.len(),
        manifest.durations.iter().sum::<f64>(),
        brief(manifest.key.as_bytes())
    ));
    // Validate the complete response before requesting any signed resource.
    asset_url(
        &cloud.credentials.region,
        &cloud.credentials.service_id,
        device,
        &manifest.key,
        true,
    )
    .inspect_err(|error| note(did, "key-url", format!("kind={} path={} url={}", error.kind, path_of(&manifest.key), brief(manifest.key.as_bytes()))))?;
    for segment in &manifest.segments {
        asset_url(
            &cloud.credentials.region,
            &cloud.credentials.service_id,
            device,
            segment,
            false,
        )
        .inspect_err(|error| note(did, "segment-url", format!("kind={} path={} url={}", error.kind, path_of(segment), brief(segment.as_bytes()))))?;
    }
    Ok(manifest)
}

impl Manifest {
    async fn key(&self, cloud: &Cloud, device: &Device) -> Result<Vec<u8>> {
        let key = cloud.camera_cloud_segment(device, &self.key, true).await?;
        if key.len() != 16 {
            return Err(AppError::new("cloudVideoKey", "云端录像暂时无法取得播放密钥。", true));
        }
        Ok(key)
    }

    /// Every segment of the event joined into one file, for single-source playback.
    async fn all(&self, cloud: &Cloud, device: &Device, index: usize, key: &[u8]) -> Result<Vec<u8>> {
        if index != 0 {
            return Err(AppError::protocol());
        }
        let mut segments = Vec::with_capacity(self.segments.len());
        for position in 0..self.segments.len() {
            segments.push(self.part(cloud, device, position, key).await?);
        }
        super::cloud_mp4::join(segments)
    }

    async fn part(&self, cloud: &Cloud, device: &Device, index: usize, key: &[u8]) -> Result<Vec<u8>> {
        let segment = self.segments.get(index).ok_or_else(AppError::protocol)?;
        let mut encrypted = cloud.camera_cloud_segment(device, segment, false).await?;
        let size = cbc::Decryptor::<aes::Aes128>::new_from_slices(key, &self.iv)
            .map_err(|_| AppError::protocol())?
            .decrypt_padded_mut::<Pkcs7>(&mut encrypted)
            .map_err(|_| {
                AppError::new("cloudVideoDecrypt", "云端录像暂时无法解密，请重试。", true)
            })?.len();
        encrypted.truncate(size);
        if size < 16 || encrypted[4..8] != *b"ftyp" || size > MAX_VIDEO {
            return Err(AppError::new("cloudVideoFormat", "此云录像的媒体格式暂时无法播放。", true));
        }
        Ok(encrypted)
    }
}

pub(crate) async fn download(cloud: &Cloud, device: &Device, date: &str, id: &str) -> Result<Vec<Vec<u8>>> {
    let manifest = prepare(cloud, device, date, id).await?;
    let key = manifest.key(cloud, device).await?;
    let mut segments = Vec::with_capacity(manifest.segments.len());
    let mut total = 0usize;
    for index in 0..manifest.segments.len() {
        let bytes = manifest.part(cloud, device, index, &key).await?;
        total += bytes.len();
        if total > MAX_VIDEO { return Err(AppError::protocol()); }
        segments.push(bytes);
    }
    Ok(segments)
}

pub async fn playlist(cloud: &Cloud, device: &Device, date: &str, id: &str) -> Result<Vec<u8>> {
    let record = super::events::record(cloud, device, date, id).await?;
    let file = record
        .file
        .ok_or_else(|| AppError::invalid("此事件没有可播放的云录像。"))?;
    cloud.camera_cloud_file(device,"/common/app/m3u8",json!({"did":device.control_did(),"model":device.model,"fileId":file,"isAlarm":true,"videoCodec":"H265"}),1024*1024).await
}
pub async fn thumbnail(cloud: &Cloud, device: &Device, date: &str, id: &str) -> Result<Vec<u8>> {
    use rand::RngCore;
    let record = super::events::record(cloud, device, date, id).await?;
    let image = record
        .image
        .ok_or_else(|| AppError::invalid("此事件没有缩略图。"))?;
    let mut iv = [0; 16];
    rand::rngs::OsRng.fill_bytes(&mut iv);
    let encrypted=cloud.camera_cloud_file(device,"/common/app/v1/img",json!({"did":device.control_did(),"stoId":image,"region":cloud.credentials.region.to_uppercase(),"segmentIv":STANDARD.encode(iv)}),2*1024*1024).await?;
    let key = STANDARD
        .decode(&cloud.credentials.security)
        .map_err(|_| AppError::protocol())?;
    cbc::Decryptor::<aes::Aes128>::new_from_slices(&key, &iv)
        .map_err(|_| AppError::protocol())?
        .decrypt_padded_vec_mut::<Pkcs7>(&encrypted)
        .map_err(|_| AppError::protocol())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn thumbnail_decryption_matches_independent_android_compatible_vector() {
        let v: serde_json::Value = serde_json::from_str(include_str!(
            "../fixtures/regression/protocol-cloud-thumbnail-vector.json"
        ))
        .unwrap();
        let decode = |field: &str| STANDARD.decode(v[field].as_str().unwrap()).unwrap();
        let key = decode("securityBase64");
        let iv = decode("segmentIvBase64");
        let encrypted = decode("ciphertextBase64");
        let plain = cbc::Decryptor::<aes::Aes128>::new_from_slices(&key, &iv)
            .unwrap()
            .decrypt_padded_vec_mut::<Pkcs7>(&encrypted)
            .unwrap();
        assert_eq!(plain, decode("plaintextBase64"));
    }
    #[test]
    fn closed_manifest() {
        let good=b"#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"https://example.invalid/key\",IV=0x00112233445566778899AABBCCDDEEFF\n#EXTINF:3.0\nhttps://example.invalid/segment\n#EXT-X-ENDLIST";
        let parsed = manifest(good).unwrap();
        assert_eq!(parsed.durations.iter().sum::<f64>(), 3.);
        assert_eq!(parsed.iv[15], 255);
        assert_eq!(parsed.segments.len(), 1);
        for bad in [
            "#EXTM3U\n",
            "#EXTM3U\n#EXT-X-ENDLIST",
            "#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:3\nsegment\n#EXT-X-ENDLIST",
        ] {
            assert!(manifest(bad.as_bytes()).is_err());
        }
        let huge = String::from_utf8(good.to_vec())
            .unwrap()
            .replace("#EXTINF:3.0", "#EXTINF:601");
        assert!(manifest(huge.as_bytes()).is_err());
    }
    #[test]
    fn media_urls_cannot_escape_device_or_processor() {
        let device:Device=serde_json::from_value(json!({"did":"fixture-device","name":"camera","model":"chuangmi.camera.81ac1","online":true,"roomId":"","roomName":""})).unwrap();
        let good="https://app.processor.smartcamera.api.mijia.tech/common/app/play/v1/key?did=fixture-device&keyInfo=fixture&yetAnotherServiceToken=fixture";
        assert!(asset_url("cn", "mijia", &device, good, true).is_ok());
        for bad in [
            good.replace("https:", "http:"),
            good.replace(
                "app.processor.smartcamera.api.mijia.tech",
                "example.invalid",
            ),
            good.replace("did=fixture-device", "did=another"),
            good.replace("/key?", "/video?"),
            good.replace("https://", "https://user:pass@"),
            good.replace(".tech/", ".tech:444/"),
        ] {
            assert!(asset_url("cn", "mijia", &device, &bad, true).is_err());
        }
    }
    #[test]
    fn segment_urls_accept_every_known_file_spelling() {
        let device:Device=serde_json::from_value(json!({"did":"fixture-device","name":"camera","model":"chuangmi.camera.0320","online":true,"roomId":"","roomName":""})).unwrap();
        let host = "https://app.processor.smartcamera.api.mijia.tech/common/app/play/v1";
        for good in [
            format!("{host}/video?did=fixture-device&fileId=fixture"),
            format!("{host}/file.mp4?did=fixture-device&fileId=fixture"),
        ] {
            assert!(asset_url("cn", "mijia", &device, &good, false).is_ok());
        }
        for bad in [
            format!("{host}/key?did=fixture-device"),
            format!("{host}/other.mp4?did=fixture-device"),
            format!("{host}/file.mp4?did=another"),
        ] {
            assert!(asset_url("cn", "mijia", &device, &bad, false).is_err());
        }
        // A segment path must never be accepted where a key is expected.
        assert!(asset_url(
            "cn",
            "mijia",
            &device,
            &format!("{host}/file.mp4?did=fixture-device"),
            true
        )
        .is_err());
    }
}
