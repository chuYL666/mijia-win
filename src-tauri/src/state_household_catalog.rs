use super::*;
use crate::household_catalog::{self, Household};

impl AppState {
    /// 合并显示用：一次取回所有家庭（我的 + 共享给我的）的设备目录，只读聚合。
    pub async fn account_devices(&self) -> Result<Vec<Household>> {
        let (cloud, generation, epoch) = {
            let inner = self.inner.lock().await;
            if !inner.authenticated() {
                return Err(AppError::auth());
            }
            (
                inner.cloud.clone().ok_or_else(AppError::auth)?,
                inner.auth_version,
                inner.auth_epoch.clone(),
            )
        };
        let future = household_catalog::load(cloud);
        tokio::pin!(future);
        let mut check = tokio::time::interval(Duration::from_millis(100));
        let homes = loop {
            tokio::select! {
                result = &mut future => break result?,
                _ = check.tick() => {
                    if epoch.load(std::sync::atomic::Ordering::Acquire) != generation {
                        return Err(AppError::stale());
                    }
                }
            }
        };
        if epoch.load(std::sync::atomic::Ordering::Acquire) != generation {
            return Err(AppError::stale());
        }
        // 存一份到状态里：共享设备要能按 did 找到自己的家庭上下文并直接控制，
        // 光靠前端传 homeId 不够，后端也得知道哪些家庭属于这个账号。
        // 只留别人共享来的家庭（含单台共享的虚拟家庭），自己家庭的设备已经在
        // `inner.devices` 里，重复存会让 `shared_switches` 白读几十台设备。
        let homes_for_state = homes.clone();
        let members = household_catalog::members(&homes);
        {
            let mut inner = self.inner.lock().await;
            if inner.auth_version != generation {
                return Err(AppError::stale());
            }
            inner.shared_homes = homes_for_state
                .iter()
                .filter(|household| household.error.is_none())
                .map(|household| household.home.id.clone())
                .collect();
            inner.shared_devices = members
                .iter()
                .filter(|(home, _)| home.shared)
                .map(|(_, device)| device.clone())
                .collect();
        }
        Ok(homes)
    }

    /// 共享设备的开关读数：看板清单要显示「正在工作 / 已关闭」，也要能原地开关。
    /// 这些设备不在当前家庭设备表里，单独按 did 走同一套面板与属性读取。
    pub async fn shared_switches(&self) -> Result<Vec<SharedSwitch>> {
        let (cloud, devices) = {
            let inner = self.inner.lock().await;
            if !inner.authenticated() {
                return Err(AppError::auth());
            }
            (
                inner.cloud.clone().ok_or_else(AppError::auth)?,
                inner.shared_devices.clone(),
            )
        };
        let mut result = Vec::new();
        for device in devices {
            // 只读设备也把通道和读数带回来：至少能显示「已关闭 / 正在进行」，
            // 开关本身由前端按 sharedReadOnly 禁用，别让它退化成一行「在线」。
            if !device.online {
                continue;
            }
            let Ok(panel) = self.specs.panel(&device).await else {
                continue;
            };
            // 开关通道不只在 `switch`/`outlet`：风扇在 `fan`、灯在 `light`、
            // 空调在 `air-conditioner`，只看前两个会让这些共享设备在看板里没有开关。
            // 同名 `on` 可能在多个服务里出现，按「谁更像整机电源」排个序。
            let Some(property) = panel
                .services
                .iter()
                .filter_map(|service| {
                    let rank = match service.name.as_str() {
                        "switch" => 0,
                        "outlet" => 1,
                        "fan" => 2,
                        "air-conditioner" => 3,
                        "light" => 4,
                        "air-purifier" => 5,
                        _ => 9,
                    };
                    service
                        .properties
                        .iter()
                        .find(|property| {
                            property.name == "on"
                                && property.format == "bool"
                                && property.access.iter().any(|access| access == "read")
                        })
                        .map(|property| (rank, property))
                })
                .min_by_key(|(rank, _)| *rank)
                .map(|(_, property)| property)
                .cloned()
            else {
                continue;
            };
            let param = serde_json::json!({"did":device.control_did(),"siid":property.siid,"piid":property.piid});
            let on = match tokio::time::timeout(Duration::from_secs(8), cloud.read(vec![param]))
                .await
            {
                Ok(Ok(rows)) => rows.iter().find_map(|row| bool_value(&row["value"])),
                _ => None,
            };
            result.push(SharedSwitch {
                did: device.did,
                siid: property.siid,
                piid: property.piid,
                on,
            });
        }
        Ok(result)
    }
}

use crate::household_catalog::SharedSwitch;

fn bool_value(value: &serde_json::Value) -> Option<bool> {
    value
        .as_bool()
        .or_else(|| value.as_u64().map(|number| number != 0))
        .or_else(|| match value.as_str() {
            Some("true") => Some(true),
            Some("false") => Some(false),
            _ => None,
        })
}
