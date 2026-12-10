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
}
