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
        Ok(homes)
    }
}
