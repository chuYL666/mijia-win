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
            if device.shared_read_only || !device.online {
                continue;
            }
            let Ok(panel) = self.specs.panel(&device).await else {
                continue;
            };
            let Some(property) = panel
                .services
                .iter()
                .filter(|service| ["switch", "outlet"].contains(&service.name.as_str()))
                .flat_map(|service| &service.properties)
                .find(|property| {
                    property.name == "on"
                        && property.format == "bool"
                        && property.access.iter().any(|access| access == "read")
                })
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
