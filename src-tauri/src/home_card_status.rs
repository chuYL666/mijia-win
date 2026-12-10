//! APK p49 -> SpecCardType/qxe -> c00: text items in the selected grid layout.
//! Display readings are separate from shortcut readback, including cache fallback.
use super::*;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HomeCardStatus {
    pub did: String,
    pub text: String,
    pub revision: u64,
    pub read_started_at: u64,
    pub fields: Vec<StatusField>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusField {
    pub id: String,
    pub value: Option<Value>,
    pub text: String,
    pub writable: bool,
    pub visible: bool,
    pub live: bool,
    pub format: StatusFormat,
    pub gates: Vec<StatusGate>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusFormat {
    pub kind: String,
    pub label: String,
    pub options: Vec<StatusOption>,
    pub unit: String,
    pub precision: Option<usize>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub integral: bool,
    pub percentage: bool,
}
#[derive(Clone, Debug, Serialize)]
pub struct StatusOption {
    pub value: Value,
    pub text: String,
}
#[derive(Clone, Debug, Serialize)]
pub struct StatusMatch {
    pub field: String,
    pub value: Option<Value>,
}
#[derive(Clone, Debug, Serialize)]
pub struct StatusGate {
    pub enable: Option<Vec<StatusMatch>>,
    pub disable: Option<Vec<StatusMatch>>,
    pub unknown: bool,
}
/// A standard sensor reading shown on the card caption even though the
/// vendor's official card layout does not include it (e.g. an air conditioner's
/// ambient temperature, a water purifier's outlet temperature).
#[derive(Clone, Debug)]
pub(super) struct ExtraReading {
    pub property: Property,
    pub(super) label: &'static str,
    pub(super) unit: &'static str,
}
pub(super) struct DisplayPlan {
    pub shortcut: Option<CardPlan>,
    pub(super) device: Device,
    pub(super) group: Option<super::switch_group::GroupPlan>,
    items: Vec<TextItem>,
    switch_states: Vec<Property>,
    /// Live electric power (watts) for outlet tiles, already de-scaled.
    meter: Option<(Property, f64)>,
    /// Ambient/humidity/water-temperature readings appended to the caption.
    extras: Vec<ExtraReading>,
    language: Value,
}

/// Pick the single readable property matching `name` inside a named service.
fn property_in(panel: &DevicePanel, service: &str, name: &str) -> Option<Property> {
    panel
        .services
        .iter()
        .find(|s| s.name == service)
        .and_then(|s| {
            s.properties.iter().find(|p| {
                p.name == name
                    && p.access.iter().any(|a| a == "read")
                    && p.unsupported_reason.is_none()
                    && matches!(p.format.as_str(), "float" | "double" | "uint8" | "uint16" | "uint32" | "int8" | "int16" | "int32")
            })
        })
        .cloned()
}

/// Readings worth showing on the card caption, beyond the official layout.
/// Only standard MIoT property names/units are accepted so we never surface a
/// same-named setting (e.g. `target-temperature`) as an ambient reading.
pub(super) fn extra_readings(panel: &DevicePanel) -> Vec<ExtraReading> {
    let category = panel
        .spec_type
        .as_deref()
        .and_then(urn_name)
        .unwrap_or_default();
    let mut out = Vec::new();
    if matches!(
        category,
        "air-conditioner" | "fan" | "ceiling-fan" | "ventilator" | "fresh-air"
    ) {
        if let Some(p) = property_in(panel, "environment", "temperature")
            .filter(|p| matches!(p.unit.as_deref(), None | Some("celsius") | Some("℃") | Some("°c")))
        {
            out.push(ExtraReading { property: p, label: "温度", unit: "℃" });
        }
        // Some AC models expose indoor humidity on the `enhance` service rather
        // than `environment`; accept both, preferring a true environment sensor.
        let humidity = property_in(panel, "environment", "relative-humidity")
            .or_else(|| property_in(panel, "environment", "humidity"))
            .or_else(|| property_in(panel, "enhance", "indoor-humidity-est"))
            .filter(|p| matches!(p.unit.as_deref(), Some("percentage") | Some("percent")));
        if let Some(p) = humidity {
            out.push(ExtraReading { property: p, label: "湿度", unit: "%" });
        }
    } else if matches!(category, "water-purifier" | "water-dispenser") {
        if let Some(p) = property_in(panel, "water-purifier", "temperature")
            .or_else(|| property_in(panel, "water-dispenser", "temperature"))
            .filter(|p| matches!(p.unit.as_deref(), None | Some("celsius") | Some("℃") | Some("°c")))
        {
            out.push(ExtraReading { property: p, label: "水温", unit: "℃" });
        }
    }
    out
}
struct TextItem {
    item: Value,
    gate: CardPlan,
}
pub(super) struct Readings {
    pub controls: Values,
    statuses: Values,
    live: HashSet<(String, u32, u32)>,
}

pub(super) async fn compile(
    specs: &SpecRepository,
    resources: &crate::ui_resources::UiResourceRepository,
    cloud: Arc<Cloud>,
    config: &ConfigBundle,
    device: &Device,
) -> Result<DisplayPlan> {
    let mut result = DisplayPlan {
        device: device.clone(),
        shortcut: None,
        group: None,
        items: vec![],
        switch_states: vec![],
        meter: None,
        extras: vec![],
        language: Value::Null,
    };
    if battery_only_cleaner(&device.model, device.spec_type.as_deref()) {
        if device.online && device.unsupported_reason.is_none() {
            let panel = specs.panel(device).await?;
            result.items = compile_items(config,device,&panel);
        }
        return Ok(result);
    }
    if device.unsupported_reason.is_some()
        || config
            .profiles
            .as_array()
            .into_iter()
            .flatten()
            .any(|row| array_strings(&row["models"]).any(|model| model == device.model))
    {
        return Ok(result);
    }
    let group_capable = matches!(device.spec_type.as_deref().and_then(urn_name), Some("switch" | "relay" | "control-panel"))
        && device.control_service_id.is_none();
    if !group_capable && device.spec_type.as_deref().is_some_and(|urn| {
        urn_name(urn)
            .and_then(|name| category_entry(config, name))
            .is_none_or(|entry| {
                !entry["card_instance"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|instance| {
                        instance["instance_type"] == 5 || instance["instance_type"] == 6
                    })
            })
    }) {
        return Ok(result);
    }
    let panel = specs.panel(device).await?;
    if battery_only_cleaner(&device.model,panel.spec_type.as_deref()) {
        result.items=compile_items(config,device,&panel);
        return Ok(result);
    }
    result.extras = extra_readings(&panel);
    if group_capable { result.group = super::switch_group::GroupPlan::new(device, panel.clone()); }
    result.switch_states = panel
        .services
        .iter()
        .filter(|s| s.name == "switch" && device.control_service_id.is_none_or(|id| s.siid == id))
        .flat_map(|s| &s.properties)
        .filter(|p| p.name == "on" && (p.format == "bool" || power_value(p, true).is_some() && power_value(p, false).is_some()) && p.access.iter().any(|a| a == "read"))
        .cloned()
        .collect();
    result.shortcut = compile_panel(config, device, &panel)?;
    result.meter = crate::energy::card_power(device, &panel).map(|(p, divisor)| (p.clone(), divisor));
    result.items = compile_items(config, device, &panel);
    if !result.items.is_empty() && device.online {
        if let Some(urn) = panel.spec_type {
            match resources.language(cloud, urn).await {
                Ok(language) => result.language = (*language.value).clone(),
                Err(error) if error.kind == "authExpired" => return Err(error),
                Err(_) => {}
            }
        }
    }
    Ok(result)
}
fn compile_items(config: &ConfigBundle, device: &Device, panel: &DevicePanel) -> Vec<TextItem> {
    if battery_only_cleaner(&device.model,panel.spec_type.as_deref()) {
        return cleaner_battery(panel).map(|property| {
            let mut battery=property.clone();
            battery.description="电量".into();battery.unit=Some("percentage".into());
            battery.access.retain(|value| value=="read");battery.value_range=Some(vec![0.,100.,1.]);
            TextItem { item:Value::Null, gate:CardPlan { device:device.clone(),kind:"text",card_type:7,
                primary:battery.clone(),target:battery,operations:vec![],dependencies:vec![],unresolved_dependency:false,
                urn:panel.spec_type.clone().unwrap_or_default() } }
        }).into_iter().collect();
    }
    let Some(urn) = panel.spec_type.as_deref() else {
        return vec![];
    };
    let Some(entry) = urn_name(urn).and_then(|name| category_entry(config, name)) else {
        return vec![];
    };
    let all = nodes(panel);
    let Some(bound) = select_layout(entry, &all, urn) else {
        return vec![];
    };
    bound
        .into_iter()
        .filter_map(|bound| {
            let card_type = bound.item["cardType"].as_u64()? as u32;
            let primary = bound.nodes.first()?.property.clone()?;
            if ![7, 8, 17].contains(&card_type)
                && !(card_type == 3
                    && urn_name(urn) == Some("curtain")
                    && primary.name == "current-position")
            {
                return None;
            }
            if !primary.access.iter().any(|a| a == "read") || primary.unsupported_reason.is_some() {
                return None;
            }
            let ops = operations(&bound.item);
            let mut dependencies = vec![];
            let mut unresolved = false;
            for matcher in ops.iter().flat_map(|op| {
                ["enable_status", "disable_status"]
                    .into_iter()
                    .flat_map(move |key| op[key].as_array().into_iter().flatten())
            }) {
                if !matcher_applies(matcher, urn) {
                    continue;
                }
                let candidates = select_nodes(&all, matcher["key"].as_str().unwrap_or(""));
                let contextual: Vec<_> = candidates
                    .iter()
                    .filter(|n| n.siid == primary.siid)
                    .collect();
                let candidate = if contextual.len() == 1 {
                    Some(contextual[0])
                } else if candidates.len() == 1 {
                    candidates.first()
                } else {
                    None
                };
                if let Some(property) = candidate.and_then(|n| n.property.as_ref()) {
                    if property.access.iter().any(|a| a == "read") {
                        dependencies.push(Dependency {
                            matcher: matcher.clone(),
                            property: property.clone(),
                        });
                    } else {
                        unresolved = true;
                    }
                } else if !candidates.is_empty() {
                    unresolved = true;
                }
            }
            Some(TextItem {
                item: bound.item,
                gate: CardPlan {
                    device: device.clone(),
                    kind: "text",
                    card_type,
                    primary: primary.clone(),
                    target: primary,
                    operations: ops,
                    dependencies,
                    unresolved_dependency: unresolved,
                    urn: urn.into(),
                },
            })
        })
        .collect()
}
pub(super) async fn read(cloud: &Cloud, home:&str, plans: &[std::sync::Arc<DisplayPlan>]) -> Result<Readings> {
    let mut seen = HashSet::new();
    let mut params = vec![];
    let mut live_only = HashSet::new();
    let mut dispenser = HashMap::<String, Vec<Value>>::new();
    for plan in plans.iter().filter(|plan| plan.device.online) {
        if battery_only_cleaner(&plan.device.model,plan.device.spec_type.as_deref())
            || plan.items.iter().any(|item|battery_only_cleaner(&plan.device.model,Some(&item.gate.urn))) {
            live_only.extend(plan.items.iter().map(|item|key(&plan.device,&item.gate.primary)));
        }
        let mut queue = |address: (String, u32, u32)| {
            if !seen.insert(address.clone()) { return; }
            let param = json!({"did":address.0,"siid":address.1,"piid":address.2});
            if plan.device.model == crate::dispenser::MODEL {
                dispenser.entry(address.0).or_default().push(param);
            } else {
                params.push(param);
            }
        };
        for property in &plan.switch_states { queue(key(&plan.device, property)); }
        if let Some((meter, _)) = &plan.meter { queue(key(&plan.device, meter)); }
        if let Some(group) = &plan.group {
            for address in group.keys(&plan.device) { queue(address); }
        }
        for card in plan.shortcut.iter().chain(plan.items.iter().map(|item| &item.gate)) {
            queue(key(&plan.device, &card.primary));
            for dependency in &card.dependencies { queue(key(&plan.device, &dependency.property)); }
        }
        for extra in &plan.extras { queue(key(&plan.device, &extra.property)); }
    }
    let mut controls = Values::new();
    if !params.is_empty() { collect_rows(&mut controls, &seen, Ok(cloud.read_observed(home,params.clone()).await?))?; }
    for (did, params) in dispenser {
        collect_rows(&mut controls, &seen, cloud.read_dispenser(&did, params).await)?;
    }
    let live = controls.keys().cloned().collect();
    let mut statuses = controls.clone();
    let missing = params.into_iter().filter(|param| {
        let address=(id(&param["did"]), param["siid"].as_u64().unwrap_or(0) as u32, param["piid"].as_u64().unwrap_or(0) as u32);
        !controls.contains_key(&address) && !live_only.contains(&address)
    }).collect::<Vec<_>>();
    if !missing.is_empty() { collect_rows(&mut statuses, &seen, cloud.read_cached(missing).await)?; }
    Ok(Readings { controls, statuses, live })
}
fn collect_rows(
    values: &mut Values,
    seen: &HashSet<(String, u32, u32)>,
    result: Result<Vec<Value>>,
) -> Result<()> {
    let rows = match result {
        Ok(rows) => rows,
        Err(e) if e.kind == "authExpired" => return Err(e),
        Err(_) => return Ok(()),
    };
    for row in rows.into_iter().filter(|r| r["code"] == 0) {
        if let (Some(siid), Some(piid), Some(value)) = (
            row["siid"].as_u64().and_then(|v| u32::try_from(v).ok()),
            row["piid"].as_u64().and_then(|v| u32::try_from(v).ok()),
            row.get("value").filter(|v| !v.is_null()),
        ) {
            let k = (id(&row["did"]), siid, piid);
            if seen.contains(&k) {
                values.insert(k, value.clone());
            }
        }
    }
    Ok(())
}
pub(super) fn describe(plan: &DisplayPlan, readings: &Readings) -> Option<HomeCardStatus> {
    if !plan.device.online {
        return None;
    }
    let fields = describe_fields(plan, readings);
    let power = meter_text(plan, readings);
    let extra = plan
        .extras
        .iter()
        .filter_map(|item| extra_text(item, plan, readings))
        .collect::<Vec<_>>()
        .join(" ");
    if let Some(mut text) = switch_state_text(plan, readings) {
        if let Some(power) = power {
            text.push(' ');
            text.push_str(&power);
        }
        if !extra.is_empty() {
            if !text.is_empty() { text.push(' '); }
            text.push_str(&extra);
        }
        return Some(HomeCardStatus {
            did: plan.device.did.clone(),
            text,
            revision: 0,
            read_started_at: 0,
            fields,
        });
    }
    let mut seen = HashSet::new();
    let mut text = plan
        .items
        .iter()
        .filter_map(|item| {
            let text = render_item(item, &plan.language, &readings.statuses)?;
            seen.insert(key(&plan.device, &item.gate.primary))
                .then_some(text)
        })
        .collect::<Vec<_>>()
        .join(" ");
    if let Some(power) = power {
        if !text.is_empty() {
            text.push(' ');
        }
        text.push_str(&power);
    }
    if !extra.is_empty() {
        if !text.is_empty() { text.push(' '); }
        text.push_str(&extra);
    }
    (!text.is_empty() || !fields.is_empty()).then(|| HomeCardStatus {
        did: plan.device.did.clone(),
        text,
        revision: 0,
        read_started_at: 0,
        fields,
    })
}

/// The caption shows watts only while the outlet is on and the reading is live;
/// a cached or unknown value would otherwise look like a current measurement.
fn meter_text(plan: &DisplayPlan, readings: &Readings) -> Option<String> {
    let (property, divisor) = plan.meter.as_ref()?;
    let address = key(&plan.device, property);
    if !readings.live.contains(&address) {
        return None;
    }
    let on = plan
        .switch_states
        .iter()
        .map(|p| readings.statuses.get(&key(&plan.device, p)).and_then(truth))
        .collect::<Vec<_>>();
    if !on.is_empty() && on.iter().all(|state| *state == Some(false)) {
        return None;
    }
    let watts = readings.statuses.get(&address)?.as_f64()? / divisor;
    if !watts.is_finite() || !(0.0..=30_000.0).contains(&watts) {
        return None;
    }
    let number = if watts < 10.0 {
        format!("{watts:.2}")
    } else if watts < 100.0 {
        format!("{watts:.1}")
    } else {
        format!("{watts:.0}")
    };
    Some(format!("{number}W"))
}

/// Format one extra reading as e.g. `温度 25.5℃`. Values are live-only so a
/// stale cached reading never masquerades as the current ambient condition.
fn extra_text(extra: &ExtraReading, plan: &DisplayPlan, readings: &Readings) -> Option<String> {
    let address = key(&plan.device, &extra.property);
    if !readings.live.contains(&address) {
        return None;
    }
    let value = readings.statuses.get(&address)?.as_f64()?;
    if !value.is_finite() {
        return None;
    }
    let number = if value.fract() == 0.0 {
        format!("{value:.0}")
    } else {
        format!("{value:.1}")
    };
    Some(format!("{} {}{}", extra.label, number, extra.unit))
}

pub(super) fn field_id(p: &Property) -> String {
    format!("{}:{}", p.siid, p.piid)
}
fn base_format(p: &Property, kind: &str, label: String) -> StatusFormat {
    StatusFormat {
        kind: kind.into(),
        label,
        options: vec![],
        unit: String::new(),
        precision: None,
        min: p.value_range.as_ref().and_then(|r| r.first()).copied(),
        max: p.value_range.as_ref().and_then(|r| r.get(1)).copied(),
        integral: p.format.starts_with("uint") || p.format.starts_with("int"),
        percentage: false,
    }
}
fn format_for(item: &TextItem, language: &Value) -> StatusFormat {
    let p = &item.gate.primary;
    let mut f = base_format(
        p,
        if p.name == "current-position" && urn_name(&item.gate.urn) == Some("curtain") {
            "position"
        } else if item.gate.card_type == 8 && p.value_list.is_some() {
            "enum"
        } else if item.gate.card_type == 8 && p.format == "bool" {
            "boolean"
        } else {
            "number"
        },
        if item.gate.card_type == 3 {
            String::new()
        } else {
            label(item, language)
        },
    );
    if let Some(list) = &p.value_list {
        f.options = list
            .iter()
            .enumerate()
            .map(|(index, o)| StatusOption {
                value: o.value.clone(),
                text: translation(
                    language,
                    &format!(
                        "service:{:03}:property:{:03}:valuelist:{index:03}",
                        p.siid, p.piid
                    ),
                )
                .unwrap_or_else(|| o.description.clone()),
            })
            .collect();
    }
    let unit = p
        .unit
        .as_deref()
        .filter(|u| !u.is_empty() && *u != "none")
        .unwrap_or_else(|| item.item["prop"]["prop_unit"].as_str().unwrap_or(""));
    f.unit = match unit {
        "celsius" => "℃",
        "percentage" => "%",
        "kelvin" => "K",
        "arcdegrees" => "°",
        "seconds" => "秒",
        "minutes" => "分钟",
        other => other,
    }
    .into();
    f.percentage = p.name == "brightness"
        && p.unit.as_deref() == Some("percentage")
        && f.max.zip(f.min).is_some_and(|(max, min)| max > min);
    f.precision = item.item["prop"]["format"]
        .as_str()
        .and_then(|f| f.strip_prefix("%.")?.strip_suffix('f')?.parse().ok())
        .filter(|v| *v <= 4);
    f
}
fn status_gates(g: &CardPlan) -> Vec<StatusGate> {
    if g.dependencies.is_empty() && !g.unresolved_dependency {
        return vec![];
    }
    g.operations
        .iter()
        .map(|op| {
            let matches = |name: &str| {
                op[name].as_array().map(|list| {
                    list.iter()
                        .map(|matcher| {
                            let d = g.dependencies.iter().find(|d| d.matcher == *matcher);
                            let value = d.and_then(|d| {
                                let desired = &matcher["value"];
                                if desired.is_string() {
                                    enum_value(&d.property, desired.as_str().unwrap()).or_else(
                                        || match desired
                                            .as_str()
                                            .unwrap()
                                            .to_ascii_lowercase()
                                            .as_str()
                                        {
                                            "true" => Some(json!(true)),
                                            "false" => Some(json!(false)),
                                            v => v.parse::<f64>().ok().map(|n| json!(n)),
                                        },
                                    )
                                } else {
                                    Some(desired.clone())
                                }
                            });
                            StatusMatch {
                                field: d.map(|d| field_id(&d.property)).unwrap_or_default(),
                                value,
                            }
                        })
                        .collect()
                })
            };
            StatusGate {
                enable: matches("enable_status"),
                disable: matches("disable_status"),
                unknown: g.unresolved_dependency,
            }
        })
        .collect()
}
fn describe_fields(plan: &DisplayPlan, readings: &Readings) -> Vec<StatusField> {
    let mut fields = vec![];
    let mut seen = HashSet::new();
    for p in &plan.switch_states {
        let k = key(&plan.device, p);
        seen.insert(field_id(p));
        let value = readings.statuses.get(&k).and_then(truth).map(Value::Bool);
        fields.push(StatusField {
            id: field_id(p),
            text: match value.as_ref().and_then(Value::as_bool) {
                Some(true) => "开",
                Some(false) => "关",
                None => "未读取",
            }
            .into(),
            value,
            writable: p.access.iter().any(|a| a == "write"),
            visible: true,
            live: readings.live.contains(&k),
            format: base_format(p, "boolean", String::new()),
            gates: vec![],
        });
    }
    if !fields.is_empty() {
        meter_field(plan, readings, &mut fields, &mut seen);
        extra_fields(plan, readings, &mut fields, &mut seen);
        return fields;
    }
    for item in &plan.items {
        let p = &item.gate.primary;
        let k = key(&plan.device, p);
        if seen.insert(field_id(p)) {
            fields.push(StatusField {
                id: field_id(p),
                value: readings.statuses.get(&k).cloned(),
                text: render_item(item, &plan.language, &readings.statuses).unwrap_or_default(),
                writable: p.access.iter().any(|a| a == "write")
                    && !matches!(
                        p.name.as_str(),
                        "current-position" | "temperature" | "relative-humidity" | "left-time"
                    ),
                visible: true,
                live: readings.live.contains(&k),
                format: format_for(item, &plan.language),
                gates: status_gates(&item.gate),
            });
        }
    }
    for item in &plan.items {
        for d in &item.gate.dependencies {
            let p = &d.property;
            let k = key(&plan.device, p);
            if seen.insert(field_id(p)) {
                fields.push(StatusField {
                    id: field_id(p),
                    value: readings.statuses.get(&k).cloned(),
                    text: String::new(),
                    writable: p.access.iter().any(|a| a == "write"),
                    visible: false,
                    live: readings.live.contains(&k),
                    format: base_format(p, "raw", String::new()),
                    gates: vec![],
                });
            }
        }
    }
    meter_field(plan, readings, &mut fields, &mut seen);
    extra_fields(plan, readings, &mut fields, &mut seen);
    fields
}
/// Expose the extra readings as visible fields so the dashboard can aggregate
/// them (e.g. whole-home average temperature) and captions stay in sync.
fn extra_fields(
    plan: &DisplayPlan,
    readings: &Readings,
    fields: &mut Vec<StatusField>,
    seen: &mut HashSet<String>,
) {
    for extra in &plan.extras {
        let address = key(&plan.device, &extra.property);
        if !seen.insert(field_id(&extra.property)) {
            continue;
        }
        fields.push(StatusField {
            id: field_id(&extra.property),
            value: readings.statuses.get(&address).cloned(),
            text: extra_text(extra, plan, readings).unwrap_or_default(),
            writable: false,
            visible: true,
            live: readings.live.contains(&address),
            format: {
                let mut f = base_format(&extra.property, "number", extra.label.into());
                f.unit = extra.unit.into();
                f.precision = Some(1);
                f
            },
            gates: vec![],
        });
    }
}
fn meter_field(
    plan: &DisplayPlan,
    readings: &Readings,
    fields: &mut Vec<StatusField>,
    seen: &mut HashSet<String>,
) {
    let Some((property, divisor)) = &plan.meter else {
        return;
    };
    let address = key(&plan.device, property);
    if !seen.insert(field_id(property)) {
        return;
    }
    let live = readings.live.contains(&address);
    let raw = readings.statuses.get(&address).cloned();
    let text = raw
        .as_ref()
        .and_then(Value::as_f64)
        .map(|value| value / divisor)
        .filter(|value| value.is_finite() && (0.0..=30_000.0).contains(value))
        .map(|value| {
            let number = if value < 10.0 {
                format!("{value:.2}")
            } else if value < 100.0 {
                format!("{value:.1}")
            } else {
                format!("{value:.0}")
            };
            format!("{number}W")
        })
        .unwrap_or_default();
    let mut format = base_format(property, "power", "功率".into());
    format.unit = "W".into();
    format.precision = Some(2);
    fields.push(StatusField {
        id: field_id(property),
        value: raw,
        text,
        writable: false,
        visible: true,
        live,
        format,
        gates: vec![],
    });
}
// Relay mode remains a control restriction in switch_mode. The homepage
// caption reports each actual on/off channel, never a wireless/flex mode count.
fn switch_state_text(plan: &DisplayPlan, readings: &Readings) -> Option<String> {
    let values: Vec<_> = plan
        .switch_states
        .iter()
        .map(|p| {
            readings
                .statuses
                .get(&key(&plan.device, p))
                .and_then(truth)
        })
        .collect();
    if values.is_empty() || values.iter().all(Option::is_none) {
        return None;
    }
    Some(
        values
            .into_iter()
            .map(|v| match v {
                Some(true) => "开",
                Some(false) => "关",
                None => "未读取",
            })
            .collect::<Vec<_>>()
            .join(" "),
    )
}

fn translation(language: &Value, key: &str) -> Option<String> {
    let data = language.get("data").unwrap_or(language);
    ["zh_cn", "en"].into_iter().find_map(|locale| {
        data[locale][key]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
    })
}
fn label(item: &TextItem, language: &Value) -> String {
    if item.item["prop_name_ignore"] == true {
        return String::new();
    }
    let p = &item.gate.primary;
    translation(
        language,
        &format!("service:{:03}:property:{:03}", p.siid, p.piid),
    )
    .unwrap_or_else(|| p.description.clone())
}
fn render_item(item: &TextItem, language: &Value, values: &Values) -> Option<String> {
    let gate = &item.gate;
    if gate.unresolved_dependency
        || gate
            .operations
            .iter()
            .any(|op| operation_enabled(gate, op, values) != Some(true))
    {
        return None;
    }
    let p = &gate.primary;
    let value = values.get(&key(&gate.device, p))?;
    let text = if p.name == "current-position" && urn_name(&gate.urn) == Some("curtain") {
        let value = value.as_f64()?;
        if !(0.0..=100.0).contains(&value) {
            return None;
        }
        if value <= 2.0 {
            "全关".into()
        } else if value >= 98.0 {
            "全开".into()
        } else {
            format!("打开{}%", value.round())
        }
    } else if gate.card_type == 8 {
        if let Some(list) = &p.value_list {
            let (index, entry) = list
                .iter()
                .enumerate()
                .find(|(_, entry)| entry.value == *value)?;
            translation(
                language,
                &format!(
                    "service:{:03}:property:{:03}:valuelist:{index:03}",
                    p.siid, p.piid
                ),
            )
            .unwrap_or_else(|| entry.description.clone())
        } else if p.format == "bool" {
            if truth(value)? {
                "开".into()
            } else {
                "关".into()
            }
        } else {
            numeric(item, value)?
        }
    } else {
        numeric(item, value)?
    };
    let label = label(item, language);
    Some(if label.is_empty() || gate.card_type == 3 {
        text
    } else {
        format!("{label} {text}")
    })
}
fn numeric(item: &TextItem, value: &Value) -> Option<String> {
    let p = &item.gate.primary;
    let mut number = value.as_f64()?;
    if !number.is_finite()
        || ((p.format.starts_with("uint") || p.format.starts_with("int")) && number.fract() != 0.0)
        || p.value_range
            .as_ref()
            .is_some_and(|r| r.len() >= 2 && (number < r[0] || number > r[1]))
    {
        return None;
    }
    let unit = p
        .unit
        .as_deref()
        .filter(|u| !u.is_empty() && *u != "none")
        .unwrap_or_else(|| item.item["prop"]["prop_unit"].as_str().unwrap_or(""));
    let unit = match unit {
        "celsius" => "℃",
        "percentage" => "%",
        "kelvin" => "K",
        "arcdegrees" => "°",
        "seconds" => "秒",
        "minutes" => "分钟",
        other => other,
    };
    if p.name == "brightness" && p.unit.as_deref() == Some("percentage") {
        if let Some(range) = p
            .value_range
            .as_ref()
            .filter(|r| r.len() >= 2 && r[1] > r[0])
        {
            number = (((number - range[0]) / (range[1] - range[0]) * 99.0) + 1.0)
                .round()
                .clamp(1.0, 100.0);
        }
    }
    let precision = item.item["prop"]["format"]
        .as_str()
        .and_then(|f| {
            f.strip_prefix("%.")?
                .strip_suffix('f')?
                .parse::<usize>()
                .ok()
        })
        .filter(|&p| p <= 4);
    let value = match precision {
        Some(precision) => format!("{number:.precision$}"),
        None => number.to_string(),
    };
    Some(format!("{value}{unit}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn config() -> ConfigBundle {
        ConfigBundle {
            fetched_at: epoch_secs(),
            miot: serde_json::from_str(include_str!("fixtures/home_status_config.json")).unwrap(),
            profiles: json!([]),
        }
    }
    fn plan(panel: DevicePanel, language: Value) -> DisplayPlan {
        let device:Device=serde_json::from_value(json!({"did":panel.did,"model":panel.model,"specType":panel.spec_type,"name":"fixture","online":true,"roomId":"r","roomName":"r"})).unwrap();
        DisplayPlan {
            group: None,
            switch_states: panel
                .services
                .iter()
                .filter(|s| s.name == "switch")
                .flat_map(|s| &s.properties)
                .filter(|p| {
                    p.name == "on" && p.format == "bool" && p.access.iter().any(|a| a == "read")
                })
                .cloned()
                .collect(),
            items: compile_items(&config(), &device, &panel),
            shortcut: compile_panel(&config(), &device, &panel).unwrap(),
            meter: None,
            extras: extra_readings(&panel),
            device,
            language,
        }
    }
    fn simple(category: &str, properties: Value) -> DevicePanel {
        let device:Device=serde_json::from_value(json!({"did":"fixture","model":"fixture.model","specType":format!("urn:miot-spec-v2:device:{category}:00000000:fixture:1"),"name":"fixture","online":true,"roomId":"r","roomName":"r"})).unwrap();
        crate::spec::parse_panel(&device,&json!({"type":device.spec_type,"services":[{"iid":2,"type":format!("urn:miot-spec-v2:service:{category}:00000000:fixture:1"),"description":category,"properties":properties}]})).unwrap()
    }
    #[test]
    fn grouped_switch_caption_reports_relays_not_wireless_modes() {
        let p = simple(
            "switch",
            json!([
                {"iid":1,"type":"urn:miot-spec-v2:property:on:00000000:fixture:1","description":"On","format":"bool","access":["read"]},
                {"iid":8,"type":"urn:miot-spec-v2:property:mode:00000000:fixture:1","description":"Mode","format":"uint8","access":["read"],"value-list":[{"value":1,"description":"Wireless"}]}
            ]),
        );
        let mut plan = plan(p, Value::Null);
        plan.shortcut = None;
        let mut second = plan.switch_states[0].clone();
        second.siid = 9;
        plan.switch_states.push(second);
        let mut third = plan.switch_states[0].clone();
        third.siid = 10;
        plan.switch_states.push(third);
        let result = describe(
            &plan,
            &readings(
                &plan,
                &[
                    (2, 1, json!(true)),
                    (9, 1, json!(false)),
                    (10, 1, json!(false)),
                    (2, 8, json!(1)),
                ],
            ),
        );
        assert_eq!(result.unwrap().text, "开 关 关");
        assert_eq!(
            switch_state_text(&plan, &readings(&plan, &[(2, 1, json!(false))])),
            Some("关 未读取 未读取".into())
        );
        assert_eq!(switch_state_text(&plan, &readings(&plan, &[])), None);
    }
    fn property(iid: u32, name: &str, format: &str, unit: &str, range: Value) -> Value {
        json!({"iid":iid,"type":format!("urn:miot-spec-v2:property:{name}:00000000:fixture:1"),"description":name,"format":format,"access":["read","notify","write"],"unit":unit,"value-range":range})
    }
    #[test]
    fn outlet_caption_shows_live_watts_only_while_on() {
        let mut plan = plan(
            simple(
                "outlet",
                json!([property(1, "on", "bool", "none", Value::Null)]),
            ),
            Value::Null,
        );
        plan.shortcut = None;
        plan.meter = Some((
            serde_json::from_value(property(9, "electric-power", "float", "watt", json!([0.0, 65535.0, 0.01]))).unwrap(),
            10.0,
        ));
        let on = describe(
            &plan,
            &readings(&plan, &[(2, 1, json!(true)), (2, 9, json!(123.0))]),
        )
        .unwrap();
        assert_eq!(on.text, "开 12.3W");
        let meter = on.fields.iter().find(|field| field.id == "2:9").unwrap();
        assert!(meter.live);
        assert_eq!(meter.text, "12.3W");
        assert_eq!(meter.format.unit, "W");
        // A relay that reports off must not advertise standby watts.
        assert_eq!(
            describe(
                &plan,
                &readings(&plan, &[(2, 1, json!(false)), (2, 9, json!(0.4))])
            )
            .unwrap()
            .text,
            "关"
        );
        // Without a live read the caption keeps the plain state text.
        assert_eq!(
            describe(&plan, &readings(&plan, &[(2, 1, json!(true))]))
                .unwrap()
                .text,
            "开"
        );
    }
    #[test]
    fn structured_switch_fields_preserve_channel_order_and_live_provenance() {
        let mut plan = plan(
            simple(
                "switch",
                json!([property(1, "on", "bool", "none", Value::Null)]),
            ),
            Value::Null,
        );
        let mut second = plan.switch_states[0].clone();
        second.siid = 9;
        second.access = vec!["read".into()];
        plan.switch_states.push(second);
        let mut display = readings(&plan, &[(2, 1, json!(false)), (9, 1, json!(true))]);
        display
            .live
            .remove(&(plan.device.control_did().into(), 9, 1));
        let status = describe(&plan, &display).unwrap();
        assert_eq!(status.text, "关 开");
        assert_eq!(
            status
                .fields
                .iter()
                .map(|f| f.id.as_str())
                .collect::<Vec<_>>(),
            vec!["2:1", "9:1"]
        );
        assert!(status.fields[0].writable && status.fields[0].live);
        assert!(!status.fields[1].writable && !status.fields[1].live);
        assert_eq!(status.fields[1].value, Some(json!(true)));
    }
    #[test]
    fn structured_light_retains_hidden_power_gate_and_numeric_format_while_off() {
        let plan = plan(
            simple(
                "light",
                json!([
                    property(1, "on", "bool", "none", Value::Null),
                    property(2, "brightness", "uint8", "percentage", json!([1, 254, 1]))
                ]),
            ),
            Value::Null,
        );
        let status = describe(
            &plan,
            &readings(&plan, &[(2, 1, json!(false)), (2, 2, json!(128))]),
        )
        .unwrap();
        assert!(status.text.is_empty());
        let brightness = status.fields.iter().find(|f| f.id == "2:2").unwrap();
        assert!(brightness.visible && brightness.writable && brightness.format.percentage);
        assert_eq!(
            (brightness.format.min, brightness.format.max),
            (Some(1.0), Some(254.0))
        );
        assert_eq!(brightness.format.unit, "%");
        assert!(brightness
            .gates
            .iter()
            .any(|g| g.disable.as_ref().is_some_and(|items| items
                .iter()
                .any(|m| m.field == "2:1" && m.value == Some(json!(false))))));
        let power = status.fields.iter().find(|f| f.id == "2:1").unwrap();
        assert!(!power.visible && power.writable && power.live);
    }
    #[test]
    fn structured_sensor_fields_remain_measured_even_if_spec_mistakenly_lists_write() {
        let plan = plan(
            simple(
                "temperature-humidity-sensor",
                json!([
                    property(1, "temperature", "float", "celsius", json!([-40, 125, 0.1])),
                    property(
                        2,
                        "relative-humidity",
                        "uint8",
                        "percentage",
                        json!([0, 100, 1])
                    )
                ]),
            ),
            Value::Null,
        );
        let status = describe(
            &plan,
            &readings(&plan, &[(2, 1, json!(26.8)), (2, 2, json!(67))]),
        )
        .unwrap();
        assert_eq!(status.text, "26.8℃ 67%");
        assert!(status.fields.iter().all(|f| !f.writable && f.live));
        assert_eq!(status.fields[0].format.unit, "℃");
        assert_eq!(status.fields[0].format.precision, Some(1));
    }
    fn readings(plan: &DisplayPlan, values: &[(u32, u32, Value)]) -> Readings {
        Readings {
            live: values
                .iter()
                .map(|(s, p, _)| (plan.device.control_did().into(), *s, *p))
                .collect(),
            controls: Values::new(),
            statuses: values
                .iter()
                .map(|(s, p, v)| ((plan.device.control_did().into(), *s, *p), v.clone()))
                .collect(),
        }
    }
    #[test]
    fn dispenser_uses_configured_ambient_sensor_and_official_translation() {
        let plan = plan(
            serde_json::from_str(include_str!("fixtures/dispenser-panel.json")).unwrap(),
            json!({"zh_cn":{"service:002:property:003":"常温温度"}}),
        );
        assert_eq!(plan.items.len(), 1);
        assert!(plan.shortcut.is_none());
        assert_eq!(
            describe(
                &plan,
                &readings(&plan, &[(2, 3, json!(25)), (6, 3, json!(95))])
            )
            .unwrap()
            .text,
            "常温温度 25.0℃"
        );
        assert!(describe(&plan, &readings(&plan, &[(6, 3, json!(95))]))
            .is_none_or(|s| s.text.is_empty()));
    }
    #[test]
    fn router_zero_is_valid_and_bad_or_missing_values_are_omitted() {
        let panel = simple(
            "router",
            json!([property(
                3,
                "connected-device-number",
                "uint32",
                "none",
                json!([0, 256, 1])
            )]),
        );
        let mut plan = plan(
            panel,
            json!({"zh_cn":{"service:002:property:003":"连接设备数"}}),
        );
        for (value, text) in [(0, "连接设备数 0"), (35, "连接设备数 35")] {
            assert_eq!(
                describe(&plan, &readings(&plan, &[(2, 3, json!(value))]))
                    .unwrap()
                    .text,
                text
            );
        }
        for value in [
            Value::Null,
            json!(-1),
            json!(999),
            json!("35"),
            json!(false),
        ] {
            assert!(describe(&plan, &readings(&plan, &[(2, 3, value)]))
                .is_none_or(|s| s.text.is_empty()));
        }
        assert!(describe(&plan, &readings(&plan, &[])).is_none_or(|s| s.text.is_empty()));
        plan.device.online = false;
        assert!(describe(&plan, &readings(&plan, &[(2, 3, json!(35))]))
            .is_none_or(|s| s.text.is_empty()));
    }
    #[test]
    fn fridge_uses_enum_index_translation_and_rejects_unknown_enum_values() {
        let panel: DevicePanel =
            serde_json::from_str(include_str!("fixtures/fridge-panel.json")).unwrap();
        let property = &panel
            .services
            .iter()
            .find(|s| s.name == "fridge")
            .unwrap()
            .properties
            .iter()
            .find(|p| p.name == "mode")
            .unwrap();
        let index = property
            .value_list
            .as_ref()
            .unwrap()
            .iter()
            .position(|v| v.value == json!(1))
            .unwrap();
        let (siid, piid) = (property.siid, property.piid);
        let mut labels = serde_json::Map::new();
        labels.insert(
            format!("service:{siid:03}:property:{piid:03}:valuelist:{index:03}"),
            json!("智能"),
        );
        let plan = plan(panel, json!({"zh_cn":labels}));
        assert_eq!(
            describe(&plan, &readings(&plan, &[(siid, piid, json!(1))]))
                .unwrap()
                .text,
            "智能"
        );
        assert!(
            describe(&plan, &readings(&plan, &[(siid, piid, json!(254))]))
                .is_none_or(|s| s.text.is_empty())
        );
    }
    #[test]
    fn sensor_formats_multiple_readings_and_keeps_missing_fields_empty() {
        let panel = simple(
            "temperature-humidity-sensor",
            json!([
                property(1, "temperature", "float", "celsius", json!([-40, 125, 0.1])),
                property(
                    2,
                    "relative-humidity",
                    "uint8",
                    "percentage",
                    json!([0, 100, 1])
                )
            ]),
        );
        let plan = plan(panel, Value::Null);
        assert_eq!(
            describe(
                &plan,
                &readings(&plan, &[(2, 1, json!(26.8)), (2, 2, json!(67))])
            )
            .unwrap()
            .text,
            "26.8℃ 67%"
        );
        assert_eq!(
            describe(&plan, &readings(&plan, &[(2, 2, json!(67))]))
                .unwrap()
                .text,
            "67%"
        );
    }
    #[test]
    fn off_or_unknown_gate_hides_brightness_and_cached_values_never_enable_shortcuts() {
        let panel = simple(
            "light",
            json!([
                property(1, "on", "bool", "none", Value::Null),
                property(2, "brightness", "uint8", "percentage", json!([1, 254, 1]))
            ]),
        );
        let plan = plan(panel, Value::Null);
        assert!(describe(&plan, &readings(&plan, &[(2, 2, json!(254))]))
            .is_none_or(|s| s.text.is_empty()));
        assert!(describe(
            &plan,
            &readings(&plan, &[(2, 1, json!(false)), (2, 2, json!(254))])
        )
        .is_none_or(|s| s.text.is_empty()));
        let display = readings(&plan, &[(2, 1, json!(true)), (2, 2, json!(254))]);
        assert_eq!(describe(&plan, &display).unwrap().text, "100%");
        let shortcut = super::super::describe(plan.shortcut.as_ref().unwrap(), &display.controls);
        assert_eq!(shortcut.selected, None);
        assert!(!shortcut.enabled);
    }
    #[test]
    fn failed_and_unrequested_rows_never_become_display_values() {
        let mut values = Values::new();
        let seen = HashSet::from([("fixture".into(), 2, 3)]);
        collect_rows(
            &mut values,
            &seen,
            Ok(vec![
                json!({"did":"fixture","siid":2,"piid":3,"code":-1,"value":35}),
                json!({"did":"other","siid":2,"piid":3,"code":0,"value":88}),
            ]),
        )
        .unwrap();
        assert!(values.is_empty());
        assert!(collect_rows(&mut values, &seen, Err(AppError::auth())).is_err());
    }

    fn published(raw: &str, model: &str) -> DevicePanel {
        let raw: Value = serde_json::from_str(raw).unwrap();
        let device: Device = serde_json::from_value(json!({
            "did":"published-summary-fixture","model":model,"name":model,
            "specType":raw["type"],"online":true,"roomId":"","roomName":""
        }))
        .unwrap();
        crate::spec::parse_panel(&device, &raw).unwrap()
    }

    #[test]
    fn published_high_iid_thermometer_uses_real_temperature_and_humidity_bindings() {
        let panel = published(
            include_str!(
                "fixtures/compatibility/temperature-humidity-sensor--xiaomi.sensor_ht.minigl.json"
            ),
            "xiaomi.sensor_ht.minigl",
        );
        let plan = plan(panel, Value::Null);
        let bindings: Vec<_> = plan
            .items
            .iter()
            .map(|item| (item.gate.primary.siid, item.gate.primary.piid))
            .collect();
        assert_eq!(bindings, vec![(2, 1001), (2, 1002)]);
        let status = describe(
            &plan,
            &readings(&plan, &[(2, 1001, json!(0.0)), (2, 1002, json!(0))]),
        )
        .unwrap();
        assert_eq!(status.text, "0.0℃ 0%");
        assert!(describe(
            &plan,
            &readings(&plan, &[(2, 1, json!(28.0)), (2, 2, json!(68))])
        )
        .is_none_or(|s| s.text.is_empty()));
    }

    #[test]
    fn published_cross_brand_router_and_dispenser_use_configured_standard_summaries() {
        let router = plan(
            published(
                include_str!("fixtures/compatibility/router--isa.router.mr01hl.json"),
                "isa.router.mr01hl",
            ),
            json!({"zh_cn":{"service:002:property:003":"连接设备数"}}),
        );
        assert_eq!(router.items.len(), 1);
        assert_eq!(
            describe(&router, &readings(&router, &[(2, 3, json!(0))]))
                .unwrap()
                .text,
            "连接设备数 0"
        );
        let dispenser = plan(
            published(
                include_str!("fixtures/compatibility/water-dispenser--yunmi.plmachine.mg2.json"),
                "yunmi.plmachine.mg2",
            ),
            json!({"zh_cn":{"service:002:property:005":"常温温度"}}),
        );
        assert_eq!(dispenser.items.len(), 1);
        assert_eq!(dispenser.items[0].gate.primary.piid, 5);
        assert_eq!(
            describe(
                &dispenser,
                &readings(&dispenser, &[(2, 5, json!(27)), (2, 6, json!(90))])
            )
            .unwrap()
            .text,
            "常温温度 27.0℃"
        );
    }

    #[test]
    fn handheld_cleaner_uses_only_its_readable_battery_and_preserves_zero_percent() {
        let summary = plan(published(include_str!("fixtures/catalog/vacuum-cleaner--whykid.cleaner.wk002.json"), "whykid.cleaner.wk002"), Value::Null);
        assert!(summary.shortcut.is_none());
        assert_eq!(summary.items.len(), 1);
        assert_eq!((summary.items[0].gate.primary.siid, summary.items[0].gate.primary.piid), (3, 1003));
        let status = describe(&summary, &readings(&summary, &[(3, 1003, json!(0))])).unwrap();
        assert_eq!(status.text, "电量 0%");
        assert!(plan(published(include_str!("fixtures/catalog/vacuum-cleaner--haikuo.cleaner.m7.json"), "haikuo.cleaner.m7"), Value::Null).items.is_empty());
    }

    #[test]
    fn every_published_model_summary_retains_real_readable_iids_without_model_gating() {
        let report: Value = serde_json::from_str(include_str!(
            "fixtures/regression/device-capabilities-matrix.json"
        ))
        .unwrap();
        let root =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/fixtures/compatibility");
        let mut examined = 0;
        for row in report["records"].as_array().unwrap() {
            let raw = std::fs::read_to_string(root.join(row["file"].as_str().unwrap())).unwrap();
            let panel = published(&raw, row["model"].as_str().unwrap());
            let summary = plan(panel.clone(), Value::Null);
            for item in summary.items {
                let actual = panel
                    .services
                    .iter()
                    .flat_map(|service| &service.properties)
                    .filter(|property| {
                        property.siid == item.gate.primary.siid
                            && property.piid == item.gate.primary.piid
                    })
                    .collect::<Vec<_>>();
                assert_eq!(actual.len(), 1, "{} ambiguous summary", panel.model);
                assert_eq!(
                    actual[0].name, item.gate.primary.name,
                    "{} semantic mismatch",
                    panel.model
                );
                assert!(actual[0].access.iter().any(|access| access == "read"));
            }
            examined += 1;
        }
        assert_eq!(examined, 74);
    }

    /// Build a panel from a minimal published-spec shape so extra-reading
    /// extraction is tested against the same names parse_panel produces.
    fn spec_panel(category: &str, services: Value) -> DevicePanel {
        let device: Device = serde_json::from_value(json!({
            "did":"fixture", "model":"fixture.model",
            "specType":format!("urn:miot-spec-v2:device:{category}:00000000:fixture:1"),
            "name":"fixture", "online":true, "roomId":"r", "roomName":"r"
        })).unwrap();
        crate::spec::parse_panel(&device, &json!({
            "type": device.spec_type,
            "services": services
        })).unwrap()
    }
    fn prop(iid: u32, name: &str, unit: &str) -> Value {
        json!({"iid":iid,"type":format!("urn:miot-spec-v2:property:{name}:00000000:fixture:1"),
               "description":name,"format":"float","unit":unit,"access":["read","notify"]})
    }
    #[test]
    fn extra_readings_pick_ambient_temperature_not_target() {
        let panel = spec_panel("air-conditioner", json!([
            {"iid":2,"type":"urn:miot-spec-v2:service:air-conditioner:00000000:fixture:1",
             "description":"AC","properties":[
                prop(4,"target-temperature","celsius"),
                prop(14,"target-humidity","percentage")
             ]},
            {"iid":4,"type":"urn:miot-spec-v2:service:environment:00000000:fixture:1",
             "description":"Environment","properties":[prop(7,"temperature","celsius")]}
        ]));
        let extras = extra_readings(&panel);
        assert_eq!(extras.len(), 1);
        assert_eq!(extras[0].property.name, "temperature");
        assert_eq!(extras[0].property.siid, 4);
        assert_eq!(extras[0].property.piid, 7);
        assert_eq!(extras[0].label, "温度");
    }
    #[test]
    fn extra_readings_include_indoor_humidity_from_enhance() {
        let panel = spec_panel("air-conditioner", json!([
            {"iid":4,"type":"urn:miot-spec-v2:service:environment:00000000:fixture:1",
             "description":"Environment","properties":[prop(7,"temperature","celsius")]},
            {"iid":10,"type":"urn:miot-spec-v2:service:enhance:00000000:fixture:1",
             "description":"Enhance","properties":[prop(35,"indoor-humidity-est","percentage")]}
        ]));
        let extras = extra_readings(&panel);
        assert_eq!(extras.len(), 2);
        assert_eq!(extras[1].property.name, "indoor-humidity-est");
        assert_eq!(extras[1].label, "湿度");
    }
    #[test]
    fn extra_readings_pick_water_purifier_temperature() {
        let panel = spec_panel("water-purifier", json!([
            {"iid":2,"type":"urn:miot-spec-v2:service:water-purifier:00000000:fixture:1",
             "description":"Purifier","properties":[prop(3,"temperature","celsius")]},
            {"iid":8,"type":"urn:miot-spec-v2:service:water-use-details:00000000:fixture:1",
             "description":"Usage","properties":[prop(2,"pure-water-output","none")]}
        ]));
        let extras = extra_readings(&panel);
        assert_eq!(extras.len(), 1);
        assert_eq!(extras[0].property.siid, 2);
        assert_eq!(extras[0].property.piid, 3);
        assert_eq!(extras[0].label, "水温");
    }
    #[test]
    fn extra_readings_render_on_caption_and_fields() {
        let panel = spec_panel("air-conditioner", json!([
            {"iid":2,"type":"urn:miot-spec-v2:service:air-conditioner:00000000:fixture:1",
             "description":"AC","properties":[prop(4,"target-temperature","celsius")]},
            {"iid":4,"type":"urn:miot-spec-v2:service:environment:00000000:fixture:1",
             "description":"Environment","properties":[prop(7,"temperature","celsius")]},
            {"iid":10,"type":"urn:miot-spec-v2:service:enhance:00000000:fixture:1",
             "description":"Enhance","properties":[prop(35,"indoor-humidity-est","percentage")]}
        ]));
        let mut p = plan(panel.clone(), Value::Null);
        p.items = vec![]; // no official layout item, like an AC without a text card
        p.shortcut = None;
        let readings = readings(&p, &[(4, 7, json!(25.5)), (10, 35, json!(55))]);
        let status = describe(&p, &readings).expect("extras must produce a status");
        assert_eq!(status.text, "温度 25.5℃ 湿度 55%");
        let temp = status.fields.iter().find(|f| f.id == "4:7").unwrap();
        assert_eq!(temp.text, "温度 25.5℃");
        assert!(temp.visible);
        assert!(temp.live);
    }
}
