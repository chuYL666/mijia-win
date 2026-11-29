//! Protocol families recovered from original plugins; shared with front-end routing.
use serde::Deserialize;
use std::sync::OnceLock;
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Sd {
    pub family: String,
    pub array_playback: bool,
    pub channels: Vec<u32>,
    pub index_bytes: usize,
    pub index_declared: u32,
    pub models: Vec<String>,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Doorbell {
    pub endpoint: String,
    pub free_retention_days: Option<u16>,
    pub models: Vec<String>,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MediaTalk {
    pub codec: String,
    pub sample_rate: u32,
}
#[derive(Deserialize, schemars::JsonSchema)]
pub struct MediaQuality {
    pub id: String,
    pub label: String,
    pub value: u8,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MediaLens {
    pub id: u8,
    pub label: String,
    pub ptz: bool,
    pub quality_field: String,
    #[allow(dead_code)]
    pub default_quality: u8,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    pub models: Vec<String>,
    pub family: String,
    pub talk: Option<MediaTalk>,
    pub ptz: bool,
    pub care: bool,
    pub qualities: Vec<MediaQuality>,
    pub minimum_firmware: Option<String>,
    #[serde(default)]
    pub lenses: Vec<MediaLens>,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Profiles {
    sd: Vec<Sd>,
    media: Vec<Media>,
    cloud_doorbells: Vec<Doorbell>,
}
fn registry() -> &'static Profiles {
    static DATA: OnceLock<Profiles> = OnceLock::new();
    DATA.get_or_init(|| {
        serde_json::from_str(include_str!("../../../src/camera-profiles.json"))
            .expect("checked camera protocol profiles")
    })
}
pub fn sd(model: &str) -> Option<&'static Sd> {
    registry().sd.iter().find(|p| {
        matches!(p.family.as_str(), "standard" | "hualai") && p.models.iter().any(|m| m == model)
    })
}
pub fn doorbell(model: &str) -> Option<&'static Doorbell> {
    registry()
        .cloud_doorbells
        .iter()
        .find(|p| p.models.iter().any(|m| m == model))
}
pub fn media(model: &str) -> Option<&'static Media> {
    media_for(model, None)
}
fn firmware_key(version: &str) -> Option<[u32; 4]> {
    let (release, build) = version.split_once('_')?;
    let mut segments = release.split('.');
    let number = |part: &str| {
        (!part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| part.parse::<u32>().ok())
            .flatten()
    };
    let key = [
        number(segments.next()?)?,
        number(segments.next()?)?,
        number(segments.next()?)?,
        number(build)?,
    ];
    segments.next().is_none().then_some(key)
}
pub fn media_for(model: &str, firmware: Option<&str>) -> Option<&'static Media> {
    registry().media.iter().find(|p| {
        p.family == "miss"
            && p.models.iter().any(|m| m == model)
            && p.minimum_firmware.as_deref().is_none_or(|minimum| {
                firmware.and_then(firmware_key).zip(firmware_key(minimum))
                    .is_some_and(|(actual, required)| actual >= required)
            })
    })
}
pub fn lenses(model: &str) -> &'static [MediaLens] {
    media(model).map_or(&[], |p| p.lenses.as_slice())
}
pub fn quality_body(model: &str, quality: u8) -> serde_json::Value {
    let mut body = serde_json::json!({"videoquality":quality});
    for lens in lenses(model) {
        // Only fields recovered from the original dual layout are accepted.
        if matches!(
            lens.quality_field.as_str(),
            "videoquality" | "videoquality2"
        ) {
            body[lens.quality_field.as_str()] = serde_json::json!(quality);
        }
    }
    body
}
/// The care assistant reads the account's cloud event list, so it works for any
/// camera the cloud already keeps events for — not only for the models whose
/// thumbnails and clips were verified one by one. The verified list still marks
/// the models that are known to work; every other camera with a media profile is
/// offered as well, and an account without the service simply gets an empty day.
pub fn care(model: &str) -> bool {
    registry()
        .media
        .iter()
        .any(|p| p.family == "miss" && p.care && p.models.iter().any(|m| m == model))
        || media(model).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profiles_are_disjoint_bounded_and_use_only_inspected_routes() {
        let mut models = std::collections::HashSet::new();
        for p in &registry().sd {
            assert!(matches!(p.family.as_str(), "standard" | "hualai"));
            assert!(p.channels == [0] || p.channels == [0, 10]);
            for m in &p.models {
                assert!(models.insert(m));
                assert!(doorbell(m).is_none());
            }
        }
        for p in &registry().cloud_doorbells {
            assert!(matches!(
                p.endpoint.as_str(),
                "/common/app/get/eventlist" | "/common/app/get/cloudlist"
            ));
            for m in &p.models {
                assert!(models.insert(m));
                assert!(sd(m).is_none());
            }
        }
        assert!(sd("unverified.camera.fixture").is_none());
        assert!(doorbell("linp.doorbell.g04").is_none());
    }
    #[test]
    fn care_reaches_past_the_verified_list_to_every_media_camera() {
        // The account's cloud event list is what the assistant reads, so a camera
        // with a media profile is offered it even without a verified thumbnail.
        let unverified = registry()
            .media
            .iter()
            .find(|p| !p.care && !p.models.is_empty())
            .expect("a media camera without verified care support");
        let model = unverified.models[0].as_str();
        assert!(media(model).is_some());
        assert!(care(model));
        assert!(!care("unverified.camera.fixture"));
    }
}
