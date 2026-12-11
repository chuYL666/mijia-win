//! 数据看板的云端历史：温度、湿度、水质、体重与全屋用电统计。
//! 只读云端，不写设备，也不做任何插值。
use crate::{
    cloud::Cloud,
    error::Result,
    models::{epoch_secs, Device, DevicePanel, Property},
    spec::SpecRepository,
};
use chrono::{Datelike, Local, TimeZone};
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
/// 用水统计同理：最多合并几台，最多试几台。
const MAX_WATER: usize = 6;
const MAX_WATER_TRIES: usize = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Metric {
    Temperature,
    Humidity,
    Water,
}

impl Metric {
    /// 用水量单独统计（要合并多台设备、还要算日用量），不在这轮循环里。
    const ALL: [Metric; 2] = [Metric::Temperature, Metric::Humidity];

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
    /// 温度/湿度实际取自哪台设备，看板卡片据此标注来源。
    pub climate_device: Option<String>,
    /// 这份冷热数据是用户手动指定的，还是自动挑的温湿度计。
    pub climate_manual: bool,
    /// 近 14 天全屋每日用水量（升），用来画柱状趋势。
    pub water: Vec<Sample>,
    /// 当日用水量（升），多台用水设备求和。
    pub water_today: Option<f64>,
    /// 当月用水量（升，自然月）。
    pub water_month: Option<f64>,
    /// 每台用水设备的分项（今日 / 当月）。
    pub water_devices: Vec<WaterUsage>,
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
    matches!(
        unit,
        "l" | "liter" | "litre" | "ml" | "milliliter" | "millilitre" | "m3" | "升" | "毫升" | "立方米"
    )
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
        //
        // 净水器的制水量在 `pure-water-output`（服务 `water-use-details`，单位 mL），
        // 名字里既没有 consumption 也没有 flow，早期版本因此整台设备被判为「没有用水计量」。
        // 这里把 output/produce/purify 也算作累计量，并让「带体积单位」的排在前面：
        // `out-water-volume`（出水设置，单位为空）不能抢在真正的累计量之前。
        Metric::Water => {
            let water = name.contains("water");
            let flow = name.contains("flow");
            let produced = name.contains("output")
                || name.contains("produce")
                || name.contains("production")
                || name.contains("purif");
            let total = name.contains("consumption")
                || name.contains("usage")
                || name.contains("volume")
                || name.contains("used")
                || name.contains("total")
                || produced;
            // 无单位声明的 pure-water-output 也按毫升算，并排到最前面，
            // 免得同设备的 `out-water-volume`（出水设置）抢走统计键。
            let volume = matches_volume_unit(&unit) || (unit.is_empty() && pure_water_output(property));
            if water && total && volume {
                Some(0)
            } else if water && total {
                Some(1)
            } else if total && flow {
                // 净水器 RO 滤芯的 `filter-used-flow`：累计制水量，名字里没有 water。
                Some(2)
            } else if water && flow {
                Some(2)
            } else if water && volume {
                Some(3)
            } else if volume {
                Some(4)
            } else if water {
                Some(5)
            } else {
                None
            }
        }
    }
}

/// 只在标准服务里找，避免把子设备的同名属性算进来。
fn property<'a>(metric: Metric, panel: &'a DevicePanel) -> Option<&'a Property> {
    properties(metric, panel).into_iter().next()
}

/// 同一指标可能有多条候选属性（净水器既有 `water-consumption` 也有 `filter-used-flow`），
/// 按优先级排好序，逐条试到能读到数据为止。
fn properties<'a>(metric: Metric, panel: &'a DevicePanel) -> Vec<&'a Property> {
    let mut ranked: Vec<(u8, &Property)> = panel
        .services
        .iter()
        .flat_map(|service| service.properties.iter())
        .filter_map(|property| score(metric, property).map(|rank| (rank, property)))
        .collect();
    ranked.sort_by_key(|(rank, _)| *rank);
    ranked.into_iter().map(|(_, property)| property).collect()
}

/// 净水器的 `pure-water-output` 在部分型号（如 lx20 / 1200G Pro）的 spec 里
/// 根本没写单位（`unit` 为空、范围 0–10000），但它固定是毫升：
/// 实测今日 4433 对应制水 127 秒，约 4.4 L，换算成升才和制水时间对得上。
fn pure_water_output(property: &Property) -> bool {
    let name = property.name.to_ascii_lowercase();
    name.contains("pure-water")
        || name.contains("water-output")
        || name.contains("produced-water")
}

/// 用水量的单位换算到升。设备有的报毫升、有的报立方米，直接当升会差三个数量级。
fn volume_scale(property: &Property) -> f64 {
    let unit = unit(property);
    match unit.as_str() {
        "ml" | "milliliter" | "millilitre" | "毫升" => 0.001,
        "m3" | "cubic-meter" | "立方米" => 1000.0,
        // 没有单位声明的纯水产量：按 MIoT 规范仍是毫升。
        _ if unit.is_empty() && pure_water_output(property) => 0.001,
        _ => 1.0,
    }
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

/// 判定「温湿度计」：只看型号/类型里的传感器线索，不做面板猜测。
/// 手动指定为空时，看板就自动接入这类设备作为室内冷热来源。
fn climate_sensor(device: &Device) -> bool {
    let text = format!(
        "{} {}",
        device.model.to_ascii_lowercase(),
        device.spec_type.as_deref().unwrap_or("").to_ascii_lowercase()
    );
    const HINTS: [&str; 8] = [
        "sensor_ht",
        "sensor-ht",
        "temp-humidity",
        "temphum",
        "hygro",
        "thermo",
        "weather",
        ":sensor:",
    ];
    HINTS.iter().any(|hint| text.contains(hint))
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

/// 读一台设备某个指标的历史：面板 → 属性 → 云端时序，空则退回当前读数。
/// 返回 `None` 表示这台设备压根没有该属性（不占候选名额）。
async fn metric_points(
    cloud: &Cloud,
    specs: &SpecRepository,
    cache: &mut HashMap<String, Option<DevicePanel>>,
    device: &Device,
    owner: &str,
    metric: Metric,
    start: u64,
    end: u64,
) -> Option<Vec<Sample>> {
    let panel = panel_for(specs, cache, device).await?;
    let property = property(metric, &panel)?;
    let key = format!("{}.{}", property.siid, property.piid);
    let mut points = read(cloud, device, owner, &key, start, end).await;
    if points.is_empty() {
        points = summary(cloud, device, owner, metric, start, end).await;
    }
    if points.is_empty() {
        if let Some(sample) = current(cloud, &panel, property).await {
            points.push(sample);
        }
    }
    Some(points)
}

fn local_midnight(day: chrono::NaiveDate) -> u64 {
    Local
        .from_local_datetime(&day.and_hms_opt(0, 0, 0).unwrap())
        .earliest()
        .map(|time| time.timestamp().max(0) as u64)
        .unwrap_or(0)
}

/// `hours` 由调用方限制在合理范围内；这里再夹一次，避免拼出超范围查询。
/// `source` 是用户在设置里手动指定的温湿度来源设备；为空时自动接入温湿度计。
pub async fn load(
    cloud: &Cloud,
    specs: &SpecRepository,
    devices: &[Device],
    owner: &str,
    hours: u32,
    source: Option<&str>,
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

    // 冷热来源：手动指定的优先；没指定就自动接入温湿度计（优先在线那台）。
    let manual = source.and_then(|did| devices.iter().find(|device| device.did == did));
    let climate = manual.or_else(|| {
        pool.iter()
            .copied()
            .find(|device| climate_sensor(device) && device.online)
            .or_else(|| pool.iter().copied().find(|device| climate_sensor(device)))
    });
    history.climate_manual = manual.is_some();

    for metric in Metric::ALL {
        // 冷热指标固定只认这一台，温度与湿度绑定同一设备，避免一冷一湿来自两台机器。
        if let Some(device) = climate {
            if matches!(metric, Metric::Temperature | Metric::Humidity) {
                if let Some(points) = metric_points(
                    cloud, specs, &mut cache, device, owner, metric, start, end,
                )
                .await
                {
                    if !points.is_empty() {
                        *history.slot(metric) = points;
                        history.climate_device = Some(device.name.clone());
                        continue;
                    }
                }
            }
        }
        // 候选按「像不像这类设备」排序，但每台都要真的在面板里找到属性才算数。
        let mut candidates = pool.clone();
        candidates.sort_by_key(|device| (!metric_hint(metric, device), hint_rank(device)));
        let mut filled = false;
        let mut tried = 0usize;
        for device in candidates {
            if tried >= MAX_TRIES {
                break;
            }
            let Some(points) = metric_points(
                cloud, specs, &mut cache, device, owner, metric, start, end,
            )
            .await
            else {
                continue;
            };
            tried += 1;
            if points.is_empty() {
                continue;
            }
            *history.slot(metric) = points;
            if history.climate_device.is_none() {
                history.climate_device = Some(device.name.clone());
            }
            filled = true;
            break;
        }
        if !filled {
            history
                .warnings
                .push(format!("{}：云端没有取到历史记录", metric.label()));
        }
    }

    // 用水统计：所有带用水计量的设备合并成一份，同时保留每台的分项。
    let mut water_devices: Vec<WaterUsage> = Vec::new();
    let mut water_days: HashMap<u64, f64> = HashMap::new();
    // 共享（只读）的净水器同样要统计，所以这里不走 `pool`，只排掉明确不支持的设备。
    let mut water_candidates: Vec<&Device> = devices
        .iter()
        .filter(|device| device.unsupported_reason.is_none())
        .collect();
    water_candidates.sort_by_key(|device| (!metric_hint(Metric::Water, device), hint_rank(device)));
    water_candidates.truncate(MAX_WATER_TRIES);
    // 整块用水统计给个总预算，别让一两台慢设备把看板拖到超时。
    let water_budget = std::time::Instant::now();
    for device in water_candidates {
        if water_devices.len() >= MAX_WATER || water_budget.elapsed() > Duration::from_secs(20) {
            break;
        }
        let Ok(Ok(report)) = timeout(
            Duration::from_secs(9),
            water_usage_cached(cloud, specs, device, owner, &mut cache),
        )
        .await
        else {
            continue;
        };
        // 有计量属性就列出来，哪怕云端今天还没数据；否则「2 台净水器」会显示成「暂无用水设备」。
        if !report.meter {
            continue;
        }
        for day in &report.days {
            *water_days.entry(day.at).or_default() += day.value;
        }
        water_devices.push(report);
    }
    let total = |pick: fn(&WaterUsage) -> Option<f64>| -> Option<f64> {
        let values: Vec<f64> = water_devices.iter().filter_map(pick).collect();
        (!values.is_empty()).then(|| round1(values.iter().sum()))
    };
    history.water_today = total(|usage| usage.today);
    history.water_month = total(|usage| usage.month);
    let mut days: Vec<Sample> = water_days
        .into_iter()
        .map(|(at, value)| Sample {
            at,
            value: round1(value),
        })
        .collect();
    days.sort_by_key(|sample| sample.at);
    history.water = days.split_off(days.len().saturating_sub(14));
    history.water_devices = water_devices;
    if history.water_devices.is_empty() {
        history
            .warnings
            .push("用水统计：没有找到带用水计量的设备".into());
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
    pub did: String,
    pub name: String,
    pub model: String,
    pub today: Option<f64>,
    pub month: Option<f64>,
    pub days: Vec<Sample>,
    /// 面板里找到了用水计量属性。即使云端还没数据，也要把这台设备列出来，
    /// 否则「2 台净水器」会显示成「暂无用水设备」。
    pub meter: bool,
}

/// 云端按天统计的用水量（属性原单位）。每行就是当天用量，比累计读数差值准。
///
/// 净水器（`xiaomi.waterpuri.*`）的统计键必须带 `prop.` 前缀，裸 `8.2` 会直接
/// 返回 -8 错误；其它设备则是裸键。两种都试，先带前缀。
async fn daily_stats(
    cloud: &Cloud,
    device: &Device,
    property: &Property,
    start: u64,
    end: u64,
) -> Vec<(u64, f64)> {
    let dotted = format!("{}.{}", property.siid, property.piid);
    for key in [format!("prop.{dotted}"), dotted] {
        let Ok(rows) = cloud
            .statistics(device, &key, "stat_day_v3", start, end, 31)
            .await
        else {
            continue;
        };
        let points = stat_points(&rows, start, end);
        if !points.is_empty() {
            return points;
        }
    }
    Vec::new()
}

/// 统计行里的 `value` 可能是 `"[2470]"`、`2470` 或 `[2470]`，统一走 `number()`。
fn stat_points(rows: &[Value], start: u64, end: u64) -> Vec<(u64, f64)> {
    let mut out: Vec<(u64, f64)> = Vec::new();
    for row in rows {
        let Some(at) = row["time"].as_u64() else {
            continue;
        };
        if at < start || at > end {
            continue;
        }
        let Some(value) = number(&row["value"]) else {
            continue;
        };
        if !value.is_finite() || value < 0.0 {
            continue;
        }
        out.push((at, value));
    }
    out.sort_by_key(|(at, _)| *at);
    out
}

/// 把按天统计折成近 14 天的柱状序列。
fn daily_series(rows: &[(u64, f64)], today_start: u64, scale: f64) -> Vec<Sample> {
    let from = today_start.saturating_sub(13 * 86400);
    let mut days: Vec<Sample> = rows
        .iter()
        .filter(|(at, _)| *at >= from)
        .map(|(at, value)| Sample {
            at: *at,
            value: round1(value * scale),
        })
        .collect();
    days.sort_by_key(|sample| sample.at);
    days
}

/// 没有日统计时，用累计读数的首尾差值倒推每日用量。
fn daily_deltas(points: &[Sample], today_start: u64) -> Vec<Sample> {
    let mut days = Vec::new();
    for offset in (0..14).rev() {
        let from = today_start.saturating_sub(offset * 86400);
        if let Some(value) = water_delta(points, from, from + 86400) {
            days.push(Sample { at: from, value });
        }
    }
    days
}

/// 净水器页面的用水统计：按累计读数差值算今日/当月，再给出近 14 天每日用量。
pub async fn water_usage(
    cloud: &Cloud,
    specs: &SpecRepository,
    device: &Device,
    owner: &str,
) -> Result<WaterUsage> {
    let mut cache = HashMap::new();
    water_usage_cached(cloud, specs, device, owner, &mut cache).await
}

/// 看板里多台设备共用同一份面板缓存，避免同一台设备被重复拉 spec。
async fn water_usage_cached(
    cloud: &Cloud,
    specs: &SpecRepository,
    device: &Device,
    owner: &str,
    cache: &mut HashMap<String, Option<DevicePanel>>,
) -> Result<WaterUsage> {
    let end = epoch_secs();
    let today = Local::now().date_naive();
    let today_start = local_midnight(today);
    // 「当月」按自然月算，用户看的是本月账单，不是滚动 30 天。
    let month_start = local_midnight(today.with_day(1).unwrap_or(today));
    let fortnight = today_start.saturating_sub(13 * 86400);
    let window = month_start.min(fortnight);
    let mut report = WaterUsage {
        did: device.did.clone(),
        name: device.name.clone(),
        model: device.model.clone(),
        ..WaterUsage::default()
    };
    let Some(panel) = panel_for(specs, cache, device).await else {
        return Ok(report);
    };
    // 净水器真正的累计制水量是 `pure-water-output`（mL），滤芯的 `filter-used-flow`
    // 排在后面；`out-water-volume` 这类设置项也可能命中，所以按分数逐条试。
    let candidates = properties(Metric::Water, &panel);
    if candidates.is_empty() {
        return Ok(report);
    }
    report.meter = true;
    for property in candidates.into_iter().take(4) {
        let scale = volume_scale(property);
        let rows = match timeout(
            Duration::from_secs(4),
            daily_stats(cloud, device, property, window, end),
        )
        .await
        {
            Ok(rows) => rows,
            Err(_) => Vec::new(),
        };
        if !rows.is_empty() {
            let today = rows
                .iter()
                .find(|(at, _)| *at >= today_start)
                .map(|(_, value)| round1(value * scale));
            let month: Vec<f64> = rows
                .iter()
                .filter(|(at, _)| *at >= month_start)
                .map(|(_, value)| *value)
                .collect();
            let month = (!month.is_empty()).then(|| round1(month.iter().sum::<f64>() * scale));
            let days = daily_series(&rows, today_start, scale);
            // 日统计本该是「每天增量」。若今日大于当月，说明这个键返回的是累计值，
            // 不能当用量用，退回累计读数差值那条路。
            let plausible = match (today, month) {
                (Some(today), Some(month)) => today <= month + 0.5,
                _ => true,
            };
            if plausible && (today.is_some() || month.is_some() || !days.is_empty()) {
                report.today = today;
                report.month = month;
                report.days = days;
                return Ok(report);
            }
        }
        let key = format!("{}.{}", property.siid, property.piid);
        let points = match timeout(
            Duration::from_secs(5),
            read(cloud, device, owner, &key, window, end),
        )
        .await
        {
            Ok(points) => points,
            Err(_) => Vec::new(),
        };
        if points.is_empty() {
            continue;
        }
        let scaled: Vec<Sample> = points
            .into_iter()
            .map(|sample| Sample {
                at: sample.at,
                value: sample.value * scale,
            })
            .collect();
        report.today = water_delta(&scaled, today_start, end);
        report.month = water_delta(&scaled, month_start, end);
        report.days = daily_deltas(&scaled, today_start);
        if report.today.is_some() || report.month.is_some() || !report.days.is_empty() {
            return Ok(report);
        }
    }
    Ok(report)
}
