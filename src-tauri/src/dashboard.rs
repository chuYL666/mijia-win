//! 数据看板的云端历史：按指标在家庭内找一台带该属性的设备，读云端时序。
//! 只读，不写云端，也不做任何插值。
use crate::{
    cloud::Cloud,
    error::Result,
    models::{epoch_secs, Device, DevicePanel, Property},
};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Metric {
    Temperature,
    Humidity,
    Power,
    Tds,
    Weight,
}

impl Metric {
    const ALL: [Metric; 5] = [
        Metric::Temperature,
        Metric::Humidity,
        Metric::Power,
        Metric::Tds,
        Metric::Weight,
    ];

    /// 设备型号粗筛，避免为每台设备都去拉一次 spec 面板。
    fn maybe(self, spec_type: &str) -> bool {
        let spec_type = spec_type.to_ascii_lowercase();
        match self {
            Metric::Temperature | Metric::Humidity => {
                spec_type.contains("sensor") || spec_type.contains("weather")
            }
            Metric::Power => spec_type.contains("outlet") || spec_type.contains("plug"),
            Metric::Tds => {
                spec_type.contains("water-purifier")
                    || spec_type.contains("waterpuri")
                    || spec_type.contains("filter")
            }
            Metric::Weight => spec_type.contains("scale") || spec_type.contains("body-fat"),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Sample {
    pub at: u64,
    pub value: f64,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    pub fetched_at: u64,
    pub temperature: Vec<Sample>,
    pub humidity: Vec<Sample>,
    pub power: Vec<Sample>,
    pub tds: Vec<Sample>,
    pub weight: Vec<Sample>,
    pub warnings: Vec<String>,
}

impl History {
    fn slot(&mut self, metric: Metric) -> &mut Vec<Sample> {
        match metric {
            Metric::Temperature => &mut self.temperature,
            Metric::Humidity => &mut self.humidity,
            Metric::Power => &mut self.power,
            Metric::Tds => &mut self.tds,
            Metric::Weight => &mut self.weight,
        }
    }
}

fn unit(property: &Property) -> String {
    property.unit.as_deref().unwrap_or("").to_ascii_lowercase()
}

fn matches(metric: Metric, property: &Property) -> bool {
    if !property.access.iter().any(|access| access == "read")
        || property.unsupported_reason.is_some()
    {
        return false;
    }
    match metric {
        Metric::Temperature => property.name == "temperature" && unit(property) == "celsius",
        Metric::Humidity => {
            property.name == "relative-humidity" || (property.name == "humidity")
        }
        Metric::Power => property.name == "electric-power" && unit(property) == "watt",
        Metric::Tds => property.name.contains("tds"),
        Metric::Weight => property.name == "weight",
    }
}

/// 只在标准服务里找，避免把子设备的同名属性算进来。
fn property<'a>(metric: Metric, panel: &'a DevicePanel) -> Option<&'a Property> {
    panel
        .services
        .iter()
        .flat_map(|service| service.properties.iter())
        .find(|property| matches(metric, property))
}

fn value(raw: &Value) -> Option<f64> {
    let number = match raw {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => text.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    number.is_finite().then_some(number)
}

fn samples(rows: &[Value], metric: Metric) -> Vec<Sample> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for row in rows {
        let Some(at) = row["time"].as_u64().or_else(|| row["timestamp"].as_u64()) else {
            continue;
        };
        let Some(value) = value(&row["value"]) else {
            continue;
        };
        // 体重秤会重复上报同一条记录，按时戳去重。
        if !seen.insert(at) {
            continue;
        }
        let _ = metric;
        out.push(Sample { at, value });
    }
    out.sort_by_key(|sample| sample.at);
    out
}

/// `hours` 由调用方限制在合理范围内；这里再夹一次，避免拼出超范围查询。
pub async fn load(
    cloud: &Cloud,
    specs: &crate::spec::SpecRepository,
    devices: &[Device],
    owner: &str,
    hours: u32,
) -> Result<History> {
    let end = epoch_secs();
    let hours = hours.clamp(1, 24 * 7) as u64;
    let start = end.saturating_sub(hours * 3600);
    let mut history = History {
        fetched_at: end,
        ..History::default()
    };
    let candidates: Vec<&Device> = devices
        .iter()
        .filter(|device| device.online && !device.shared_read_only && device.split_route.is_none())
        .collect();
    for metric in Metric::ALL {
        // 每个指标最多试三台，够用又不至于把整个家庭的面板都拉一遍。
        let mut tried = 0;
        for device in &candidates {
            if tried >= 3 {
                break;
            }
            let spec_type = device.spec_type.as_deref().unwrap_or("");
            if !metric.maybe(spec_type) {
                continue;
            }
            tried += 1;
            let Ok(panel) = specs.panel(device).await else {
                continue;
            };
            let Some(property) = property(metric, &panel) else {
                continue;
            };
            let key = format!("{}.{}", property.siid, property.piid);
            let Ok(rows) = cloud
                .history_page(device, owner, &key, start, end, 1000)
                .await
            else {
                continue;
            };
            let points = samples(&rows, metric);
            if points.is_empty() {
                continue;
            }
            *history.slot(metric) = points;
            break;
        }
        if history.slot(metric).is_empty() {
            history
                .warnings
                .push(format!("{} 暂无云端历史", label(metric)));
        }
    }
    Ok(history)
}

fn label(metric: Metric) -> &'static str {
    match metric {
        Metric::Temperature => "温度",
        Metric::Humidity => "湿度",
        Metric::Power => "功率",
        Metric::Tds => "水质",
        Metric::Weight => "体重",
    }
}
