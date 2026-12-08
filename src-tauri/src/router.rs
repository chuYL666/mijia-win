//! Read-only network status for the verified router model.
use crate::{
    cloud::Cloud,
    error::{AppError, Result},
    models::{epoch_secs, Device},
};
use serde::Serialize;
use serde_json::{json, Value};
pub const MODEL: &str = "xiaomi.router.rn02";
/// Every Mi Home router publishes the same read-only status endpoints, so the
/// variant after `router.` does not decide support. The response still has to
/// carry the account's own gateway id before any value reaches the UI.
pub fn is_router_model(model: &str) -> bool {
    let mut parts = model.split('.');
    matches!(
        (parts.next(), parts.next(), parts.next(), parts.next()),
        (Some(vendor), Some("router"), Some(variant), None)
            if !vendor.is_empty() && !variant.is_empty()
    )
}
pub const INIT: &str = "/appgateway/third/miwifi/app/r/api/xqsystem/init_info";
pub const STATUS: &str = "/appgateway/third/miwifi/app/r/api/misystem/status";
pub const CLIENTS: &str = "/appgateway/third/miwifi/app/s/api/device_list";
pub const ROUTERS: &str = "/appgateway/third/miwifi/app/s/admin/deviceList";
pub(crate) fn is_read_path(path: &str) -> bool {
    [INIT, STATUS, CLIENTS, ROUTERS].contains(&path)
}
pub(crate) fn is_gateway_path(path: &str) -> bool {
    is_read_path(path)
}
pub fn gateway_id(device: &Device) -> Result<&str> {
    if !is_router_model(&device.model) || device.split_route.is_some() {
        return Err(AppError::new(
            "unsupported",
            "此设备不是路由器型号。",
            false,
        ));
    }
    let id = device
        .did
        .strip_prefix("miwifi.")
        .or(device.partner_id.as_deref())
        .filter(|id| !id.is_empty() && id.len() <= 256 && !id.chars().any(char::is_control));
    id.ok_or_else(|| AppError::new("unsupported", "设备未提供路由器的真实网关标识。", false))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouterNode {
    pub name: Option<String>,
    pub hardware: Option<String>,
    pub rom_version: Option<String>,
    pub online: Option<bool>,
    pub redmi: Option<bool>,
    pub mesh: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouterReport {
    pub did: String,
    pub model: String,
    pub fetched_at: u64,
    pub network: String,
    pub connected: Option<bool>,
    pub upload_bps: Option<u64>,
    pub download_bps: Option<u64>,
    pub wifi7: Option<bool>,
    pub display_name: Option<String>,
    pub hardware: Option<String>,
    pub rom_version: Option<String>,
    pub redmi: Option<bool>,
    pub support_160m: Option<bool>,
    pub mesh_support: Option<bool>,
    pub country_code: Option<String>,
    pub uptime_sec: Option<u64>,
    pub memory_usage: Option<f64>,
    pub memory_total: Option<String>,
    pub cpu_load: Option<f64>,
    pub cpu_hz: Option<String>,
    pub cpu_core: Option<u64>,
    pub temperature: Option<i64>,
    pub client_count: Option<u64>,
    pub nodes: Vec<RouterNode>,
    pub warnings: Vec<String>,
}
fn integer(v: &Value) -> Option<u64> {
    v.as_u64().filter(|v| *v <= 9_007_199_254_740_991)
}
fn binary(v: &Value) -> Option<bool> {
    v.as_bool().or_else(|| match v.as_u64() {
        Some(0) => Some(false),
        Some(1) => Some(true),
        _ => None,
    })
}
fn text(v: &Value) -> Option<String> {
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 120 && !s.chars().any(char::is_control))
        .map(str::to_owned)
}
fn number(v: &Value) -> Option<f64> {
    let value = match v {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) => s.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    value.is_finite().then_some(value)
}
fn ratio(v: &Value) -> Option<f64> {
    number(v).filter(|v| (0.0..=1.0).contains(v))
}
fn seconds(v: &Value) -> Option<u64> {
    number(v).filter(|v| *v >= 0.0 && *v < 1.0e12).map(|v| v as u64)
}
fn success(value: &Value) -> Result<()> {
    let code = value["code"]
        .as_i64()
        .or_else(|| value["code"].as_str()?.parse().ok())
        .ok_or_else(AppError::protocol)?;
    if code == 0 {
        Ok(())
    } else {
        Err(AppError::new(
            "routerGateway",
            format!("路由器读取失败（代码 {code}）。"),
            false,
        ))
    }
}
fn accept(result: Result<Value>, label: &str, warnings: &mut Vec<String>) -> Result<Option<Value>> {
    match result.and_then(|value| {
        success(&value)?;
        Ok(value)
    }) {
        Ok(value) => Ok(Some(value)),
        Err(e) if e.kind == "authExpired" => Err(e),
        Err(e) => {
            warnings.push(format!("{label}暂不可用：{}", e.message));
            Ok(None)
        }
    }
}
/// Optional enrichment: a gateway that does not publish runtime details for
/// this model simply hides those rows instead of warning on every poll.
fn accept_optional(result: Result<Value>) -> Result<Option<Value>> {
    match result.and_then(|value| {
        success(&value)?;
        Ok(value)
    }) {
        Ok(value) => Ok(Some(value)),
        Err(e) if e.kind == "authExpired" => Err(e),
        Err(_) => Ok(None),
    }
}

/// WAN 速率只需要 device_list 这一个接口，首页每秒级刷新不必拉全量状态。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rates {
    pub did: String,
    pub fetched_at: u64,
    pub upload_bps: Option<u64>,
    pub download_bps: Option<u64>,
}
pub async fn rates(cloud: &Cloud, device: &Device) -> Result<Rates> {
    let id = gateway_id(device)?;
    if !device.online {
        return Err(AppError::new("offline", "路由器已离线。", false));
    }
    let traffic = cloud
        .request_router_read(
            CLIENTS,
            json!({"method":"GET","params":{"deviceId":id,"routerID":id,"locale":"zh_CN","v":"2","refresh":"1"}}),
            &device.model,
        )
        .await?;
    success(&traffic)?;
    let upload_bps = integer(&traffic["wanTX"]);
    let download_bps = integer(&traffic["wanRX"]);
    if upload_bps.is_none() && download_bps.is_none() {
        return Err(AppError::new(
            "routerGateway",
            "路由器暂未上报实时速率。",
            true,
        ));
    }
    Ok(Rates {
        did: device.did.clone(),
        fetched_at: epoch_secs(),
        upload_bps,
        download_bps,
    })
}

pub async fn load(cloud: &Cloud, device: &Device) -> Result<RouterReport> {
    let id = gateway_id(device)?;
    if !device.online {
        return Err(AppError::new("offline", "路由器已离线。", false));
    }
    let (init,status,routers,traffic)=tokio::join!(
  cloud.request_router_read(INIT,json!({"method":"POST","params":{"deviceId":id}}),&device.model),
  cloud.request_router_read(STATUS,json!({"method":"GET","params":{"deviceId":id}}),&device.model),
  cloud.request_router_read(ROUTERS,json!({"method":"GET","params":{"deviceId":id}}),&device.model),
  cloud.request_router_read(CLIENTS,json!({"method":"GET","params":{"deviceId":id,"routerID":id,"locale":"zh_CN","v":"2","refresh":"1"}}),&device.model)
 );
    // These endpoints supply only aggregate status. Per-client details are
    // neither decoded nor returned to the UI, and no Wi-Fi/password/tool
    // requests run.
    decode(device, id, init, status, routers, traffic)
}
fn nodes(value: &Value, skip: Option<&str>) -> Vec<RouterNode> {
    let rows = value["mesh_nodes"]
        .as_array()
        .or_else(|| value["deviceList"].as_array())
        .map(Vec::as_slice)
        .unwrap_or_default();
    rows.iter()
        .filter(|row| skip.is_none() || row["id"].as_str() != skip)
        .filter_map(|row| {
            let name = text(&row["name"])
                .or_else(|| text(&row["displayName"]))
                .or_else(|| text(&row["routername"]));
            let hardware = text(&row["hardware"]);
            let rom_version = text(&row["romversion"]).or_else(|| text(&row["romVersion"]));
            let online = binary(&row["online"]);
            let redmi = binary(&row["isRedmi"]);
            let mesh = binary(&row["isMesh"]).or_else(|| binary(&row["child_router"]));
            if name.is_none() && hardware.is_none() && rom_version.is_none() {
                return None;
            }
            Some(RouterNode {
                name,
                hardware,
                rom_version,
                online,
                redmi,
                mesh,
            })
        })
        .take(16)
        .collect()
}
fn decode(
    device: &Device,
    id: &str,
    init: Result<Value>,
    status: Result<Value>,
    routers: Result<Value>,
    traffic: Result<Value>,
) -> Result<RouterReport> {
    let mut warnings = vec![];
    let init = accept(init, "网络状态", &mut warnings)?.filter(|v| {
        let matches = v["routerId"].as_str() == Some(id);
        if !matches {
            warnings.push("网络状态的路由器标识不匹配，已忽略。".into());
        }
        matches
    });
    let status = accept_optional(status)?;
    let routers = accept(routers, "路由器信息", &mut warnings)?;
    let router = routers
        .as_ref()
        .and_then(|v| v["deviceList"].as_array())
        .and_then(|v| v.iter().find(|r| r["id"].as_str() == Some(id)));
    let traffic = accept(traffic, "网络速度", &mut warnings)?;
    let client_count = traffic
        .as_ref()
        .and_then(|v| v["devices"].as_array())
        .map(|v| v.len() as u64)
        .or_else(|| {
            status
                .as_ref()
                .and_then(|v| v["count"]["online"].as_u64())
        });
    Ok(RouterReport {
        did: device.did.clone(),
        model: device.model.clone(),
        fetched_at: epoch_secs(),
        network: if init.is_some() { "ok" } else { "unknown" }.into(),
        connected: init.as_ref().and_then(|v| binary(&v["connect"])),
        upload_bps: traffic.as_ref().and_then(|v| integer(&v["wanTX"])),
        download_bps: traffic.as_ref().and_then(|v| integer(&v["wanRX"])),
        wifi7: router.and_then(|v| binary(&v["capabilities"]["Wi-Fi_7"])),
        display_name: init.as_ref().and_then(|v| text(&v["displayName"])),
        hardware: init
            .as_ref()
            .and_then(|v| text(&v["hardware"]))
            .or_else(|| router.and_then(|v| text(&v["hardware"]))),
        rom_version: init
            .as_ref()
            .and_then(|v| text(&v["romversion"]).or_else(|| text(&v["romVersion"])))
            .or_else(|| router.and_then(|v| text(&v["romVersion"]))),
        redmi: init.as_ref().and_then(|v| binary(&v["isRedmi"])),
        support_160m: init.as_ref().and_then(|v| binary(&v["support160M"])),
        mesh_support: init.as_ref().and_then(|v| binary(&v["isSupportMesh"])),
        country_code: init.as_ref().and_then(|v| text(&v["countrycode"])),
        uptime_sec: status
            .as_ref()
            .and_then(|v| seconds(&v["upTime"]).or_else(|| seconds(&v["uptime"]))),
        memory_usage: status
            .as_ref()
            .and_then(|v| ratio(&v["mem"]["usage"]).or_else(|| ratio(&v["memory"]["usage"]))),
        memory_total: status
            .as_ref()
            .and_then(|v| text(&v["mem"]["total"]).or_else(|| text(&v["memory"]["total"]))),
        cpu_load: status.as_ref().and_then(|v| ratio(&v["cpu"]["load"])),
        cpu_hz: status.as_ref().and_then(|v| text(&v["cpu"]["hz"])),
        cpu_core: status.as_ref().and_then(|v| v["cpu"]["core"].as_u64()),
        temperature: status
            .as_ref()
            .and_then(|v| number(&v["temperature"]))
            .filter(|v| *v > 0.0 && *v < 200.0)
            .map(|v| v as i64),
        client_count,
        nodes: init
            .as_ref()
            .map(|v| nodes(v, None))
            .filter(|n| !n.is_empty())
            .or_else(|| routers.as_ref().map(|v| nodes(v, Some(id))))
            .unwrap_or_default(),
        warnings,
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    fn device() -> Device {
        serde_json::from_value(json!({"did":"miwifi.fixture","model":MODEL,"online":true,"name":"router","roomId":"r","roomName":"r"})).unwrap()
    }
    fn init() -> Result<Value> {
        Ok(json!({"code":0,"routerId":"fixture"}))
    }
    fn routers() -> Result<Value> {
        Ok(json!({"code":0,"deviceList":[{"id":"fixture","capabilities":{"Wi-Fi_7":1}}]}))
    }
    fn status() -> Result<Value> {
        Ok(json!({"code":0,"upTime":"86400.5","mem":{"usage":0.38,"total":"512 M"},"cpu":{"load":0.126,"core":4,"hz":"1.2GHz"},"temperature":57,"count":{"online":7,"all":9}}))
    }
    #[test]
    fn reports_network_and_aggregate_rates_without_client_or_password_data() {
        let report=decode(&device(),"fixture",init(),status(),routers(),Ok(json!({"code":0,"wanTX":0,"wanRX":2510000,"devices":[{"mac":"AA:BB:CC:DD:EE:FF","password":"private"}]}))).unwrap();
        assert_eq!(report.network, "ok");
        assert_eq!(report.upload_bps, Some(0));
        assert_eq!(report.download_bps, Some(2510000));
        assert_eq!(report.wifi7, Some(true));
        assert_eq!(report.client_count, Some(1));
        let value = serde_json::to_value(report).unwrap();
        assert!(value.get("clients").is_none());
        assert!(value.get("filteredClients").is_none());
        assert!(!value.to_string().contains("private"));
        assert!(!value.to_string().contains("AA:BB:CC:DD:EE:FF"));
    }
    #[test]
    fn hardware_firmware_and_runtime_details_come_from_the_gateway() {
        let init = Ok(json!({
            "code":0,"routerId":"fixture","hardware":"RD08","romversion":"1.1.26",
            "displayName":"Xiaomi路由器BE6500 Pro","isRedmi":0,"isSupportMesh":1,
            "support160M":1,"countrycode":"CN","connect":1,
            "mesh_nodes":[{"name":"书房节点","hardware":"RD03","romversion":"1.0.98","online":1,"isMesh":1}]
        }));
        let r = decode(&device(), "fixture", init, status(), routers(), Ok(json!({"code":0,"wanTX":12,"wanRX":34})))
            .unwrap();
        assert_eq!(r.display_name.as_deref(), Some("Xiaomi路由器BE6500 Pro"));
        assert_eq!(r.hardware.as_deref(), Some("RD08"));
        assert_eq!(r.rom_version.as_deref(), Some("1.1.26"));
        assert_eq!(r.support_160m, Some(true));
        assert_eq!(r.mesh_support, Some(true));
        assert_eq!(r.connected, Some(true));
        assert_eq!(r.country_code.as_deref(), Some("CN"));
        assert_eq!(r.uptime_sec, Some(86400));
        assert_eq!(r.memory_total.as_deref(), Some("512 M"));
        assert!((r.memory_usage.unwrap() - 0.38).abs() < 1e-9);
        assert_eq!(r.cpu_core, Some(4));
        assert_eq!(r.temperature, Some(57));
        assert_eq!(r.client_count, Some(7));
        assert_eq!(r.nodes.len(), 1);
        assert_eq!(r.nodes[0].name.as_deref(), Some("书房节点"));
        assert_eq!(r.nodes[0].online, Some(true));
    }
    #[test]
    fn unavailable_or_wrong_identity_never_looks_like_a_healthy_connection() {
        let r = decode(
            &device(),
            "fixture",
            Ok(json!({"code":0,"routerId":"other"})),
            status(),
            routers(),
            Ok(json!({"code":0})),
        )
        .unwrap();
        assert_eq!(r.network, "unknown");
        assert_eq!(r.download_bps, None);
        assert!(!r.warnings.is_empty());
        let r = decode(
            &device(),
            "fixture",
            init(),
            status(),
            routers(),
            Err(AppError::new("network", "offline", true)),
        )
        .unwrap();
        assert_eq!(r.network, "ok");
        assert_eq!(r.upload_bps, None);
        assert_eq!(r.download_bps, None);
    }
    #[test]
    fn expired_authentication_and_invalid_rates_are_not_hidden() {
        assert!(decode(
            &device(),
            "fixture",
            Err(AppError::auth()),
            status(),
            routers(),
            Ok(json!({"code":0}))
        )
        .is_err());
        let r = decode(
            &device(),
            "fixture",
            init(),
            status(),
            routers(),
            Ok(json!({"code":0,"wanTX":-1,"wanRX":"unknown"})),
        )
        .unwrap();
        assert_eq!(r.upload_bps, None);
        assert_eq!(r.download_bps, None);
    }
    #[test]
    fn a_failing_runtime_probe_degrades_to_the_network_card_only() {
        let r = decode(
            &device(),
            "fixture",
            init(),
            Err(AppError::new("routerGateway", "not found", false)),
            routers(),
            Ok(json!({"code":0,"wanTX":1,"wanRX":2})),
        )
        .unwrap();
        assert_eq!(r.network, "ok");
        assert_eq!(r.uptime_sec, None);
        assert_eq!(r.memory_usage, None);
        assert_eq!(r.temperature, None);
        assert_eq!(r.upload_bps, Some(1));
        assert!(r.warnings.is_empty());
        assert!(decode(
            &device(),
            "fixture",
            init(),
            Err(AppError::auth()),
            routers(),
            Ok(json!({"code":0}))
        )
        .is_err());
    }
    #[test]
    fn only_the_status_read_paths_are_allowed() {
        for path in [INIT, STATUS, CLIENTS, ROUTERS] {
            assert!(is_read_path(path));
        }
        for path in [
            "/appgateway/third/miwifi/app/r/api/xqnetwork/wifi_detail_all",
            "/appgateway/third/miwifi/app/r/api/xqnetwork/start_wifi_eno",
            "/appgateway/third/miwifi/app/s/api/set_device_nickname",
            "/appgateway/third/miwifi/app/r/api/misystem/set_channel",
            "/appgateway/third/miwifi/app/r/api/misystem/reboot",
        ] {
            assert!(!is_gateway_path(path));
        }
    }
    #[test]
    fn authenticated_gateway_identity_is_required() {
        assert_eq!(gateway_id(&device()).unwrap(), "fixture");
        let mut d = device();
        d.did = "unknown".into();
        assert!(gateway_id(&d).is_err());
        d.partner_id = Some("private-gateway".into());
        assert_eq!(gateway_id(&d).unwrap(), "private-gateway");
        assert!(!serde_json::to_string(&d)
            .unwrap()
            .contains("private-gateway"));
    }

    #[test]
    fn any_router_variant_uses_the_same_read_only_status_endpoints() {
        for model in ["xiaomi.router.r3p", "xiaomi.router.ra74", "redmi.router.ax5"] {
            assert!(is_router_model(model));
        }
        for model in [
            "xiaomi.router",
            "xiaomi.router.r3p.extra",
            "xiaomi.waterpuri.lx5",
            "",
        ] {
            assert!(!is_router_model(model));
        }
        let mut d = device();
        d.model = "xiaomi.router.r3p".into();
        assert_eq!(gateway_id(&d).unwrap(), "fixture");
        d.model = "xiaomi.waterpuri.lx5".into();
        assert!(gateway_id(&d).is_err());
    }

}
