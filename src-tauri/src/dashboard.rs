//! 数据看板的云端历史：温度、湿度、水质、体重与全屋用电统计。
//! 只读云端，不写设备，也不做任何插值。
use crate::{
    cloud::Cloud,
    error::Result,
    models::{epoch_secs, Device, DevicePanel, Property},
    spec::SpecRepository,
};
use chrono::{Local, TimeZone};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use tokio::time::{timeout, Duration};

/// 用水量属性是累计读数（升，只增不减），当日/当月用量取区间内首尾差值。
fn water_delta(points: &[Sample], from: u64, to: u64) -> Option<f64> {
    let before = points
        .iter()
        .filter(|sample| sample.at < from)
        .last()
        .map(|sample| sample.value);
    let inside: Vec<&Sample> = points
        .iter()
        .filter(|sample| sample.at >= from && sample.at < to)
        .collect();
    let first = inside.first()?.value;
    let last = inside.last()?.value;
    // 只有一条且没有更早的基线时算不出差值，不猜。
    if inside.len() < 2 && before.is_none() {
        return None;
    }
    let delta = last - before.unwrap_or(first);
    (delta.is_finite() && delta >= 0.0).then(|| round1(delta))
}

/// 面板要靠云端 MIoT 描述才能定位 siid/piid，每个指标最多试这么多台，避免拖慢首页。
const MAX_TRIES: usize = 4;
/// 用电统计最多合并这么多台设备，够覆盖插座 + 空调伴侣 + 智能开关。
const MAX_ENERGY: usize = 6;
/// 日统计是逐台云端查询，一次最多试这么多台，避免拖住看板加载。
const MAX_ENERGY_TRIES: usize = 10;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Metric {
    Temperature,
    Humidity,
    Water,
}

impl Metric {
    const ALL: [Metric; 3] = [Metric::Temperature, Metric::Humidity, Metric::Water];

    fn label(self) -> &'static str {
        match self {
            Metric::Temperature => "温度",
            Metric::Humidity => "湿度",
            Metric::Water => "用水量",
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Sample {
    pub at: u64,
    pub value: f64,
}

/// 单台设备的用电量（kWh）。`today`/`yesterday` 取当天/前一天的日统计。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnergyUsage {
    pub did: String,
    pub name: String,
    pub model: String,
    pub today: Option<f64>,
    pub yesterday: Option<f64>,
    pub month: Option<f64>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    pub fetched_at: u64,
    pub temperature: Vec<Sample>,
    pub humidity: Vec<Sample>,
    /// 用水量（升）。
    pub water: Vec<Sample>,
    /// 当日用水量（升），按累计读数首尾差值算。
    pub water_today: Option<f64>,
    /// 当月用水量（升）。
    pub water_month: Option<f64>,
    /// 全屋合计（今日 / 近 30 天），单位 kWh。
    pub energy_today: Option<f64>,
    pub energy_month: Option<f64>,
    /// 近 14 天的全屋日用电量，用来画柱状趋势。
    pub energy_days: Vec<Sample>,
    pub energy: Vec<EnergyUsage>,
    pub warnings: Vec<String>,
}

impl History {
    fn slot(&mut self, metric: Metric) -> &mut Vec<Sample> {
        match metric {
            Metric::Temperature => &mut self.temperature,
            Metric::Humidity => &mut self.humidity,
            Metric::Water => &mut self.water,
        }
    }
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn round3(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

fn unit(property: &Property) -> String {
    property.unit.as_deref().unwrap_or("").to_ascii_lowercase()
}

fn matches_volume_unit(unit: &str) -> bool {
    matches!(unit, "l" | "liter" | "litre" | "m3" | "升" | "立方米")
}

/// 属性能不能算这个指标；数字越小越优先，`None` 表示不匹配。
fn score(metric: Metric, property: &Property) -> Option<u8> {
    if !property.access.iter().any(|access| access == "read")
        || property.unsupported_reason.is_some()
    {
        return None;
    }
    let name = property.name.to_ascii_lowercase();
    let unit = unit(property);
    match metric {
        Metric::Temperature => (name == "temperature"
            && (unit.is_empty() || unit.contains("cels") || unit == "℃" || unit == "°c"))
            .then_some(0),
        Metric::Humidity => name.contains("humidity").then_some(0),
        // 累计用水量优先；只有流量属性的设备退一步用流量。
        Metric::Water => {
            let water = name.contains("water");
            let flow = name.contains("flow");
            let total = name.contains("consumption")
                || name.contains("usage")
                || name.contains("volume")
                || name.contains("used")
                || name.contains("total");
            if water && total {
                Some(0)
            } else if water && flow {
                Some(1)
            } else if flow || (water && matches_volume_unit(&unit)) {
                Some(2)
            } else {
                None
            }
        }
    }
}

/// 只在标准服务里找，避免把子设备的同名属性算进来。
fn property<'a>(metric: Metric, panel: &'a DevicePanel) -> Option<&'a Property> {
    panel
        .services
        .iter()
        .flat_map(|service| service.properties.iter())
        .filter_map(|property| score(metric, property).map(|rank| (rank, property)))
        .min_by_key(|(rank, _)| *rank)
        .map(|(_, property)| property)
}

/// 云端的 `value` 是 `"[27.4]"` 这样的 JSON 字符串（或数字），两种都要认。
fn number(raw: &Value) -> Option<f64> {
    let value = match raw {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => {
            let text = text.trim();
            match text.parse::<f64>() {
                Ok(value) => Some(value),
                Err(_) => serde_json::from_str::<Value>(text)
                    .ok()
                    .as_ref()
                    .and_then(number),
            }
        }
        Value::Array(items) => items.first().and_then(number),
        _ => None,
    }?;
    value.is_finite().then_some(value)
}

fn samples(rows: &[Value]) -> Vec<Sample> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for row in rows {
        let Some(at) = row["time"].as_u64().or_else(|| row["timestamp"].as_u64()) else {
            continue;
        };
        let Some(value) = number(&row["value"]) else {
            continue;
        };
        // 体重秤会重复上报同一条记录，按时戳去重。
        if !seen.insert(at) {
            continue;
        }
        out.push(Sample { at, value });
    }
    out.sort_by_key(|sample| sample.at);
    out
}

/// 按属性键读历史；蓝牙 mesh 子设备的日志可能挂在网关 did 下，两种都试。
async fn read(
    cloud: &Cloud,
    device: &Device,
    owner: &str,
    key: &str,
    start: u64,
    end: u64,
) -> Vec<Sample> {
    let mut dids = vec![device.did.as_str()];
    if device.control_did() != device.did {
        dids.push(device.control_did());
    }
    for did in dids {
        let Ok(rows) = cloud
            .history_page_for(did, &device.model, owner, key, start, end, 1000)
            .await
        else {
            continue;
        };
        let points = samples(&rows);
        if !points.is_empty() {
            return points;
        }
    }
    Vec::new()
}

/// 温湿度传感器常把记录写进 `historykey` 的区间汇总，属性键读不到时补这一路。
async fn summary(
    cloud: &Cloud,
    device: &Device,
    owner: &str,
    metric: Metric,
    start: u64,
    end: u64,
) -> Vec<Sample> {
    let (low, high) = match metric {
        Metric::Temperature => ("temperaturelow", "temperaturehigh"),
        Metric::Humidity => ("lowHumidity", "highHumidity"),
        _ => return Vec::new(),
    };
    let Ok(rows) = cloud
        .history_page_for(&device.did, &device.model, owner, "historykey", start, end, 1000)
        .await
    else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for row in &rows {
        let Some(at) = row["time"].as_u64() else {
            continue;
        };
        if at < start || at > end || !seen.insert(at) {
            continue;
        }
        let Some(text) = row["value"].as_str() else {
            continue;
        };
        let Ok(data) = serde_json::from_str::<Value>(text) else {
            continue;
        };
        let (Some(low), Some(high)) = (number(&data[low]), number(&data[high])) else {
            continue;
        };
        if low > high {
            continue;
        }
        out.push(Sample {
            at,
            value: round1((low + high) / 2.0),
        });
    }
    out.sort_by_key(|sample| sample.at);
    out
}

/// 有明确线索的设备优先，别把面板名额浪费在路由器、网关这类设备上。
fn hint_rank(device: &Device) -> u8 {
    let text = format!(
        "{} {}",
        device.model.to_ascii_lowercase(),
        device.spec_type.as_deref().unwrap_or("").to_ascii_lowercase()
    );
    const HINTS: [&str; 10] = [
        "sensor",
        "weather",
        "outlet",
        "plug",
        "purifier",
        "filter",
        "scale",
        "body-fat",
        "water",
        "meter",
    ];
    if HINTS.iter().any(|hint| text.contains(hint)) {
        0
    } else {
        1
    }
}

/// 这个指标可能出在哪类设备上，用来把候选排到前面（只排序，不作为判定）。
fn metric_hint(metric: Metric, device: &Device) -> bool {
    let text = format!(
        "{} {}",
        device.model.to_ascii_lowercase(),
        device.spec_type.as_deref().unwrap_or("").to_ascii_lowercase()
    );
    let hints: &[&str] = match metric {
        Metric::Temperature | Metric::Humidity => &[
            "sensor",
            "weather",
            "humid",
            "thermo",
            "acpartner",
            "air-conditioner",
        ],
        Metric::Water => &["purifier", "filter", "water", "meter"],
    };
    hints.iter().any(|hint| text.contains(hint))
}

/// 带电量计量的设备类型，用来把插座/计量开关排到用电统计的候选前面。
fn energy_hint(device: &Device) -> bool {
    let text = format!(
        "{} {}",
        device.model.to_ascii_lowercase(),
        device.spec_type.as_deref().unwrap_or("").to_ascii_lowercase()
    );
    [
        "outlet",
        "plug",
        "socket",
        "meter",
        "acpartner",
        "switch",
        "power-strip",
    ]
    .iter()
    .any(|hint| text.contains(hint))
}

/// 同一台设备的面板只取一次，多个指标共用。
async fn panel_for(
    specs: &SpecRepository,
    cache: &mut HashMap<String, Option<DevicePanel>>,
    device: &Device,
) -> Option<DevicePanel> {
    if let Some(entry) = cache.get(&device.did) {
        return entry.clone();
    }
    let panel = match timeout(Duration::from_secs(4), specs.panel(device)).await {
        Ok(Ok(panel)) if panel.unsupported_reason.is_none() => Some(panel),
        _ => None,
    };
    cache.insert(device.did.clone(), panel.clone());
    panel
}

/// 历史为空时补一次当前读数，至少让卡片显示实时值而不是「--」。
async fn current(cloud: &Cloud, panel: &DevicePanel, property: &Property) -> Option<Sample> {
    let rows = timeout(
        Duration::from_secs(5),
        cloud.read_panel_property(panel, property.siid, property.piid),
    )
    .await
    .ok()?
    .ok()?;
    let value = rows.iter().find_map(|row| {
        (row["siid"].as_u64() == Some(u64::from(property.siid))
            && row["piid"].as_u64() == Some(u64::from(property.piid)))
        .then(|| number(&row["value"]))
        .flatten()
    })?;
    Some(Sample {
        at: epoch_secs(),
        value: round1(value),
    })
}

fn local_midnight(day: chrono::NaiveDate) -> u64 {
    Local
        .from_local_datetime(&day.and_hms_opt(0, 0, 0).unwrap())
        .earliest()
        .map(|time| time.timestamp().max(0) as u64)
        .unwrap_or(0)
}

/// `hours` 由调用方限制在合理范围内；这里再夹一次，避免拼出超范围查询。
pub async fn load(
    cloud: &Cloud,
    specs: &SpecRepository,
    devices: &[Device],
    owner: &str,
    hours: u32,
) -> Result<History> {
    let end = epoch_secs();
    let hours = hours.clamp(1, 24 * 7) as u64;
    let start = end.saturating_sub(hours * 3600);
    let now = Local::now();
    let today_start = local_midnight(now.date_naive());
    let month_start = today_start.saturating_sub(29 * 86400);
    let mut history = History {
        fetched_at: end,
        ..History::default()
    };

    let mut pool: Vec<&Device> = devices
        .iter()
        .filter(|device| !device.shared_read_only && device.unsupported_reason.is_none())
        .collect();
    pool.sort_by_key(|device| hint_rank(device));

    // 面板按设备缓存：同一台设备被多个指标用到时只拉一次。
    let mut cache: HashMap<String, Option<DevicePanel>> = HashMap::new();

    for metric in Metric::ALL {
        // 候选按「像不像这类设备」排序，但每台都要真的在面板里找到属性才算数。
        let mut candidates = pool.clone();
        candidates.sort_by_key(|device| (!metric_hint(metric, device), hint_rank(device)));
        let mut filled = false;
        let mut tried = 0usize;
        for device in candidates {
            if tried >= MAX_TRIES {
                break;
            }
            let Some(panel) = panel_for(specs, &mut cache, device).await else {
                continue;
            };
            let Some(property) = property(metric, &panel) else {
                continue;
            };
            tried += 1;
            let key = format!("{}.{}", property.siid, property.piid);
            // 用水量要算当月累计，读的窗口比其它指标长。
            let from = if metric == Metric::Water {
                month_start.min(start)
            } else {
                start
            };
            let mut points = read(cloud, device, owner, &key, from, end).await;
            if points.is_empty() {
                points = summary(cloud, device, owner, metric, start, end).await;
            }
            // 没有历史就补一次当前读数，别让卡片一直显示「--」。
            if points.is_empty() {
                if let Some(sample) = current(cloud, &panel, property).await {
                    points.push(sample);
                }
            }
            if points.is_empty() {
                continue;
            }
            if metric == Metric::Water {
                history.water_today = water_delta(&points, today_start, end);
                history.water_month = water_delta(&points, month_start, end);
            }
            *history.slot(metric) = points;
            filled = true;
            break;
        }
        if !filled {
            history
                .warnings
                .push(format!("{}：云端没有取到历史记录", metric.label()));
        }
    }

    // 用电统计：把所有带计量服务的设备合并成一份，同时保留每台的分项。
    let yesterday_start = today_start.saturating_sub(86400);
    let mut day_totals: HashMap<u64, f64> = HashMap::new();
    let mut energy_candidates = pool.clone();
    energy_candidates.sort_by_key(|device| (!energy_hint(device), hint_rank(device)));
    energy_candidates.truncate(MAX_ENERGY_TRIES);
    for device in energy_candidates {
        if history.energy.len() >= MAX_ENERGY {
            break;
        }
        let Some(panel) = panel_for(specs, &mut cache, device).await else {
            continue;
        };
        let Ok(Ok(rows)) = timeout(
            Duration::from_secs(8),
            crate::energy::daily_usage(cloud, device, &panel, month_start, end, 31),
        )
        .await
        else {
            continue;
        };
        if rows.is_empty() {
            continue;
        }
        let pick = |from: u64, to: u64| {
            rows.iter()
                .find(|(at, _)| *at >= from && *at < to)
                .map(|(_, value)| round3(*value))
        };
        let today = pick(today_start, end);
        let yesterday = pick(yesterday_start, today_start);
        let month = round3(rows.iter().map(|(_, value)| *value).sum());
        for (at, value) in &rows {
            *day_totals.entry(*at).or_default() += *value;
        }
        history.energy.push(EnergyUsage {
            did: device.did.clone(),
            name: device.name.clone(),
            model: device.model.clone(),
            today,
            yesterday,
            month: Some(month),
        });
    }
    history
        .energy
        .sort_by(|a, b| b.month.unwrap_or(0.0).total_cmp(&a.month.unwrap_or(0.0)));
    let total = |values: Vec<f64>| {
        (!values.is_empty()).then(|| round3(values.iter().sum::<f64>()))
    };
    history.energy_today = total(history.energy.iter().filter_map(|entry| entry.today).collect());
    history.energy_month = total(history.energy.iter().filter_map(|entry| entry.month).collect());
    let mut days: Vec<Sample> = day_totals
        .into_iter()
        .map(|(at, value)| Sample {
            at,
            value: round3(value),
        })
        .collect();
    days.sort_by_key(|sample| sample.at);
    history.energy_days = days.split_off(days.len().saturating_sub(14));
    if history.energy.is_empty() {
        history
            .warnings
            .push("用电统计：没有找到带电量计量的设备".into());
    }
    Ok(history)
}

/// 单台设备的用水统计（升）：今日、当月，以及近 14 天每日用量。
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaterUsage {
    pub today: Option<f64>,
    pub month: Option<f64>,
    pub days: Vec<Sample>,
}

/// 净水器页面的用水统计：按累计读数差值算今日/当月，再给出近 14 天每日用量。
pub async fn water_usage(
    cloud: &Cloud,
    specs: &SpecRepository,
    device: &Device,
    owner: &str,
) -> Result<WaterUsage> {
    let end = epoch_secs();
    let now = Local::now();
    let today_start = local_midnight(now.date_naive());
    let month_start = today_start.saturating_sub(29 * 86400);
    let mut report = WaterUsage::default();
    let mut cache = HashMap::new();
    let Some(panel) = panel_for(specs, &mut cache, device).await else {
        return Ok(report);
    };
    let Some(property) = property(Metric::Water, &panel) else {
        return Ok(report);
    };
    let key = format!("{}.{}", property.siid, property.piid);
    let points = read(cloud, device, owner, &key, month_start, end).await;
    if points.is_empty() {
        return Ok(report);
    }
    report.today = water_delta(&points, today_start, end);
    report.month = water_delta(&points, month_start, end);
    let mut days = Vec::new();
    for offset in (0..14).rev() {
        let from = today_start.saturating_sub(offset * 86400);
        if let Some(value) = water_delta(&points, from, from + 86400) {
            days.push(Sample { at: from, value });
        }
    }
    report.days = days;
    Ok(report)
}
