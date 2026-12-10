//! 账号凭据存储。
//!
//! 桌面端沿用系统凭据库；安卓没有 keyring 后端，凭据落在应用私有目录里，
//! 只有本应用自身的 uid 能读到。

use std::fmt;

#[derive(Debug)]
pub enum Error {
    NoEntry,
    Other,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoEntry => write!(f, "no entry"),
            Self::Other => write!(f, "credential store failure"),
        }
    }
}

#[cfg(not(target_os = "android"))]
mod backend {
    use super::Error;

    pub struct Entry {
        inner: keyring::Entry,
    }

    impl Entry {
        pub fn new(service: &str, account: &str) -> Result<Self, Error> {
            keyring::Entry::new(service, account)
                .map(|inner| Self { inner })
                .map_err(|_| Error::Other)
        }
        pub fn get_password(&self) -> Result<String, Error> {
            self.inner.get_password().map_err(|error| match error {
                keyring::Error::NoEntry => Error::NoEntry,
                _ => Error::Other,
            })
        }
        pub fn set_password(&self, value: &str) -> Result<(), Error> {
            self.inner.set_password(value).map_err(|_| Error::Other)
        }
        pub fn delete_credential(&self) -> Result<(), Error> {
            self.inner.delete_credential().map_err(|error| match error {
                keyring::Error::NoEntry => Error::NoEntry,
                _ => Error::Other,
            })
        }
    }
}

#[cfg(target_os = "android")]
mod backend {
    use super::Error;
    use std::io::Write;
    use std::path::PathBuf;
    use std::sync::OnceLock;

    static DIR: OnceLock<PathBuf> = OnceLock::new();

    /// 由移动端入口在 Tauri 初始化后调用，之后所有读写都落在应用私有目录。
    /// 覆盖安装/升级时绝不清空 credentials.json：只要用户没有卸载、没有清除
    /// 应用数据，并且签名不变，升级后就应继续使用原来的登录态。
    pub fn install(dir: PathBuf) {
        let _ = std::fs::create_dir_all(&dir);
        let _ = DIR.set(dir);
    }

    fn file() -> Result<PathBuf, Error> {
        let dir = DIR.get().ok_or(Error::Other)?;
        std::fs::create_dir_all(dir).map_err(|_| Error::Other)?;
        Ok(dir.join("credentials.json"))
    }

    pub struct Entry {
        service: String,
        account: String,
    }

    impl Entry {
        pub fn new(service: &str, account: &str) -> Result<Self, Error> {
            Ok(Self {
                service: service.to_owned(),
                account: account.to_owned(),
            })
        }
        fn read_all() -> Result<Vec<(String, String)>, Error> {
            let path = file()?;
            let Ok(text) = std::fs::read_to_string(path) else {
                return Ok(Vec::new());
            };
            Ok(serde_json::from_str(&text).unwrap_or_default())
        }
        pub fn get_password(&self) -> Result<String, Error> {
            Self::read_all()?
                .into_iter()
                .find(|(key, _)| key == &self.key())
                .map(|(_, value)| value)
                .ok_or(Error::NoEntry)
        }
        fn key(&self) -> String {
            format!("{}\u{1f}{}", self.service, self.account)
        }
        pub fn set_password(&self, value: &str) -> Result<(), Error> {
            let mut rows = Self::read_all()?;
            match rows.iter_mut().find(|(key, _)| key == &self.key()) {
                Some(row) => row.1 = value.to_owned(),
                None => rows.push((self.key(), value.to_owned())),
            }
            let path = file()?;
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create(true).truncate(true);
            let mut handle = options.open(path).map_err(|_| Error::Other)?;
            let body = serde_json::to_vec(&rows).map_err(|_| Error::Other)?;
            handle.write_all(&body).map_err(|_| Error::Other)
        }
        pub fn delete_credential(&self) -> Result<(), Error> {
            let mut rows = Self::read_all()?;
            let before = rows.len();
            rows.retain(|(key, _)| key != &self.key());
            if rows.len() == before {
                return Err(Error::NoEntry);
            }
            let path = file()?;
            std::fs::write(path, serde_json::to_vec(&rows).unwrap_or_default())
                .map_err(|_| Error::Other)
        }
    }
}

pub use backend::Entry;

#[cfg(target_os = "android")]
pub use backend::install;
