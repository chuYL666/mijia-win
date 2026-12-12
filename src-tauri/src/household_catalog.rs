//! 账号级设备目录：把「我的家庭 + 别人共享给我的家庭」的全部设备一次取回，
//! 供首页合并显示。只读聚合，不改变当前选中家庭的控制上下文。
use crate::{
    cloud::Cloud,
    error::{AppError, Result},
    models::{Device, Home},
};
use serde::Serialize;
use std::sync::Arc;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Household {
    pub home: Home,
    pub devices: Vec<Device>,
    pub error: Option<AppError>,
}

/// 一台共享设备的开关通道与当前读数；看板清单用它显示与直接开关。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedSwitch {
    pub did: String,
    pub siid: u32,
    pub piid: u32,
    pub on: Option<bool>,
}

/// 逐个家庭拉设备列表；一次最多并发 3 个家庭，失败的只标错误不拖累其它家庭。
pub async fn load(cloud: Arc<Cloud>) -> Result<Vec<Household>> {
    let homes = cloud.homes().await?;
    let mut result = Vec::with_capacity(homes.len());
    for chunk in homes.chunks(3) {
        let mut jobs = tokio::task::JoinSet::new();
        for (index, home) in chunk.iter().cloned().enumerate() {
            let cloud = cloud.clone();
            jobs.spawn(async move {
                let devices = cloud.home_devices(&home).await;
                (index, home, devices)
            });
        }
        let mut rows = Vec::with_capacity(chunk.len());
        while let Some(job) = jobs.join_next().await {
            let (index, home, devices) = job.map_err(|_| AppError::stale())?;
            let (devices, error) = match devices {
                Ok(devices) => (devices, None),
                Err(error) => (Vec::new(), Some(error)),
            };
            rows.push((
                index,
                Household {
                    home,
                    devices,
                    error,
                },
            ));
        }
        rows.sort_by_key(|(index, _)| *index);
        result.extend(rows.into_iter().map(|(_, row)| row));
    }
    // 别人只共享了「一台设备」、没共享整套家庭时，它不在任何 homelist 里；
    // 这类设备按施主分组补进目录，首页的「共享设备」区块和看板统计才覆盖得到。
    // 拉取失败只少这一块，不影响自己家庭的设备。
    if let Ok(shared) = cloud.separated_devices().await {
        let mut known: std::collections::HashSet<String> = result
            .iter()
            .flat_map(|household| household.devices.iter().map(|device| device.did.clone()))
            .collect();
        let mut groups: Vec<(String, Home, Vec<Device>)> = Vec::new();
        for (home, device) in shared {
            if !known.insert(device.did.clone()) {
                continue;
            }
            match groups
                .iter_mut()
                .find(|(home_id, _, _)| home_id == &home.id)
            {
                Some((_, _, devices)) => devices.push(device),
                None => groups.push((home.id.clone(), home, vec![device])),
            }
        }
        // 单台共享的设备来自账号级设备页，parse_device 只拿到原始 icon；
        // 和家里设备卡一样补拉模型对应的产品图，避免退化成通用示意图。
        for (_, _, devices) in &mut groups {
            cloud.attach_artwork(devices).await?;
        }
        result.extend(groups.into_iter().map(|(_, home, devices)| Household {
            home,
            devices,
            error: None,
        }));
    }
    Ok(result)
}

/// 每台设备所属家庭查表：合并显示里按 did 找到自己的家庭上下文。
pub fn members(homes: &[Household]) -> Vec<(Home, Device)> {
    let mut seen = std::collections::HashSet::new();
    homes
        .iter()
        .filter(|household| household.error.is_none())
        .flat_map(|household| {
            household
                .devices
                .iter()
                .map(move |device| (&household.home, device))
        })
        .filter(move |(_, device)| seen.insert(device.did.as_str()))
        .map(|(home, device)| (home.clone(), device.clone()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home(id: &str, shared: bool) -> Home {
        serde_json::from_value(serde_json::json!({
            "id":id,"name":id,"ownerId":if shared {"7"} else {"1"},"rooms":[],"shared":shared
        }))
        .unwrap()
    }

    fn device(did: &str) -> Device {
        serde_json::from_value(serde_json::json!({
            "did":did,"name":did,"model":"fixture.light.a","online":true,"roomId":"r","roomName":"room"
        }))
        .unwrap()
    }

    #[test]
    fn duplicated_ids_keep_the_first_household_permissions() {
        let mut shared = device("dup");
        shared.shared_read_only = true;
        let homes = vec![
            Household {
                home: home("mine", false),
                devices: vec![shared, device("only-mine")],
                error: None,
            },
            Household {
                home: home("friend", true),
                devices: vec![device("dup"), device("theirs")],
                error: None,
            },
            Household {
                home: home("broken", true),
                devices: vec![],
                error: Some(AppError::stale()),
            },
        ];
        let members = members(&homes);
        let routes: Vec<_> = members
            .iter()
            .map(|(home, device)| (home.id.as_str(), device.did.as_str()))
            .collect();
        assert_eq!(
            routes,
            vec![("mine", "dup"), ("mine", "only-mine"), ("friend", "theirs")]
        );
        assert!(members[0].1.shared_read_only);
        assert!(!members[0].0.shared);
        assert!(members[2].0.shared);
    }
}
