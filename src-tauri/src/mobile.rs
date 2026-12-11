//! 安卓端九宫格实时监控的最小运行入口。
//!
//! 只开放登录、家庭/摄像头清单和监控墙本身；桌面端的卡片、MCP、更新、
//! 回放与对讲都不在这里注册。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use md5::{Digest, Md5};
use tauri::{Emitter, Manager};
use futures_util::StreamExt;
use tokio::sync::Mutex;

use crate::auth::{self, Credentials, LoginAttempt, PollResult};
use crate::cloud::Cloud;
use crate::error::{AppError, Result};
use crate::models::{Device, DevicePanel, Home, PollView, QrView, SessionView};
use crate::monitor::{Registry, Row};
use crate::spec::SpecRepository;

#[derive(Default)]
struct Inner {
    login: Option<Arc<LoginAttempt>>,
    cloud: Option<Arc<Cloud>>,
    homes: Vec<Home>,
    password: Option<PasswordAttempt>,
}

/// 手机号+密码登录的小米会话（带 cookie，验证码必须和同一会话配对）。
struct PasswordAttempt {
    user: String,
    client: reqwest::Client,
    sign: String,
    qs: String,
    callback: String,
}

const LOGIN_UA: &str =
    "Android-7.1.1-1.0.0-ONEPLUS A3010-136-XXXXXXXXXX-APP-mijia";

#[derive(serde::Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
enum PasswordOutcome {
    NeedCaptcha { image: String },
    Ok { session: SessionView },
    Verify { message: String },
}

pub struct MobileState {
    inner: Mutex<Inner>,
    registry: Registry,
    devices: std::sync::RwLock<HashMap<String, Vec<Device>>>,
    specs: Arc<SpecRepository>,
    /// 只有 WebView 明确报告不支持 HEVC MSE 时才开启；开启后 HEVC 分片
    /// 同时投递给原生 ExoPlayer，WebView 不再尝试用它自己的 MSE 解码。
    native_hevc: AtomicBool,
}

impl MobileState {
    fn new() -> Result<Self> {
        Ok(Self {
            inner: Mutex::new(Inner::default()),
            registry: Registry::default(),
            devices: std::sync::RwLock::new(HashMap::new()),
            specs: Arc::new(SpecRepository::new()?),
            native_hevc: AtomicBool::new(false),
        })
    }
    async fn stored_credentials(&self) -> Result<Option<auth::Credentials>> {
        auth::load()
    }

    async fn cloud(&self) -> Result<Arc<Cloud>> {
        if let Some(cloud) = self.inner.lock().await.cloud.clone() {
            return Ok(cloud);
        }
        let credentials = self.stored_credentials().await?.ok_or_else(AppError::auth)?;
        let cloud = Arc::new(Cloud::new(credentials)?);
        self.inner.lock().await.cloud = Some(cloud.clone());
        Ok(cloud)
    }
    async fn home(&self, home_id: &str, cloud: &Arc<Cloud>) -> Result<Home> {
        {
            let inner = self.inner.lock().await;
            if let Some(home) = inner.homes.iter().find(|home| home.id == home_id) {
                return Ok(home.clone());
            }
        }
        let homes = cloud.homes().await?;
        let found = homes.iter().find(|home| home.id == home_id).cloned();
        let mut inner = self.inner.lock().await;
        inner.homes = homes;
        found.ok_or_else(|| AppError::invalid("家庭不存在或已不在该账号下。"))
    }
    async fn find_device(
        &self,
        cloud: &Arc<Cloud>,
        home_id: &str,
        did: &str,
    ) -> Result<Device> {
        // 先在当前家庭里找；找不到再到账号级单台共享设备目录里找（别人只共享一台、
        // 没共享整套家庭时，这类设备不在任何家庭列表里）。
        if let Ok(home) = self.home(home_id, cloud).await {
            if let Some(device) = cloud.devices(&home).await?.into_iter().find(|d| d.did == did) {
                return Ok(device);
            }
        }
        if let Ok(shared) = cloud.separated_devices().await {
            if let Some((_, device)) = shared.into_iter().find(|(_, d)| d.did == did) {
                return Ok(device);
            }
        }
        Err(AppError::invalid("设备不在当前家庭或共享清单里。"))
    }
}

/// 聚合当前家庭设备与账号级单台共享设备，按 did 去重。
/// 与桌面端 household_catalog 一致：别人只共享一台、没共享整套家庭的插座/摄像头
/// 也会出现在移动端看板与清单里。
async fn devices_with_shared(
    cloud: &Arc<Cloud>,
    home: &Home,
    cameras_only: bool,
) -> Result<Vec<Device>> {
    let mut devices = if cameras_only {
        cloud.monitor_devices(home).await?
    } else {
        cloud.home_devices(home).await?
    };
    let mut seen: HashSet<String> = devices.iter().map(|d| d.did.clone()).collect();
    // 共享设备目录拉取失败只少这一块，不影响自己家庭的设备。
    if let Ok(shared) = cloud.separated_devices().await {
        for (_, device) in shared {
            if seen.insert(device.did.clone()) {
                devices.push(device);
            }
        }
    }
    Ok(devices)
}

#[tauri::command]
async fn mobile_session(state: tauri::State<'_, MobileState>) -> Result<SessionView> {
    // 会话是否存在只看私有目录里保存的凭据；Cloud 连接留到拉家庭/摄像头时再建立，
    // 避免临时网络或 Cloud 初始化失败把已覆盖安装保留下来的登录态误判成退出。
    let stored = state.stored_credentials().await.ok().flatten();
    Ok(match stored {
        Some(credentials) => credentials.view(),
        None => SessionView {
            logged_in: false,
            user_id: None,
            region: "cn".into(),
        },
    })
}

async fn password_attempt(user: &str) -> Result<PasswordAttempt> {
    let jar = Arc::new(reqwest::cookie::Jar::default());
    jar.add_cookie_str(
        &format!("deviceId={}; Path=/; Secure", uuid::Uuid::new_v4().simple()),
        &reqwest::Url::parse("https://account.xiaomi.com").map_err(|_| AppError::protocol())?,
    );
    let client = reqwest::Client::builder()
        .user_agent(LOGIN_UA)
        .cookie_provider(jar)
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(AppError::network)?;
    let text = client
        .get("https://account.xiaomi.com/pass/serviceLogin")
        .query(&[("sid", "mijia"), ("_json", "true"), ("_locale", "zh_CN")])
        .send()
        .await
        .map_err(AppError::network)?
        .text()
        .await
        .map_err(AppError::network)?;
    let data: serde_json::Value =
        serde_json::from_str(text.trim_start_matches("&&&START&&&"))
            .map_err(|_| AppError::new("login", "小米登录页返回异常，请改用扫码登录。", true))?;
    let field = |key: &str| -> Result<String> {
        data[key]
            .as_str()
            .map(|value| value.to_owned())
            .ok_or_else(|| AppError::new("login", "小米登录页返回异常，请改用扫码登录。", true))
    };
    Ok(PasswordAttempt {
        user: user.to_owned(),
        client,
        sign: field("_sign")?,
        qs: field("qs")?,
        callback: field("callback")?,
    })
}

async fn captcha_image(client: &reqwest::Client) -> Result<String> {
    let url = format!(
        "https://account.xiaomi.com/pass/getCode?icodeType=login&{}",
        rand::random::<f64>()
    );
    let response = client.get(url).send().await.map_err(AppError::network)?;
    if !response.status().is_success() {
        return Err(AppError::new("login", "验证码图片加载失败。", true));
    }
    let bytes = response.bytes().await.map_err(AppError::network)?;
    Ok(format!("data:image/png;base64,{}", B64.encode(&bytes)))
}

/// 用登录拿到的 location 换正式米家会话：cookies 里带 serviceToken，body 里带 ssecurity。
async fn exchange_sts(
    client: &reqwest::Client,
    location: &str,
) -> Result<(String, String, String, String)> {
    let response = client.get(location).send().await.map_err(AppError::network)?;
    let status = response.status().as_u16();
    if !matches!(status, 200 | 302 | 303) {
        return Err(AppError::new("login", "登录成功但换取米家会话失败，请重试。", true));
    }
    let mut token: Option<String> = None;
    let mut security_cookie: Option<String> = None;
    for cookie in response.cookies() {
        match cookie.name() {
            "mijia_serviceToken" => token = Some(cookie.value().to_owned()),
            "serviceToken" if token.is_none() => token = Some(cookie.value().to_owned()),
            "ssecurity" | "psecurity" if security_cookie.is_none() => {
                security_cookie = Some(cookie.value().to_owned())
            }
            _ => {}
        }
    }
    let text = response.text().await.unwrap_or_default();
    let data: serde_json::Value =
        serde_json::from_str(text.trim_start_matches("&&&START&&&")).unwrap_or(serde_json::Value::Null);
    let security = data["ssecurity"]
        .as_str()
        .or_else(|| data["psecurity"].as_str())
        .map(|value| value.to_owned())
        .or(security_cookie)
        .ok_or_else(|| {
            AppError::new("login", "小米没有返回会话密钥，请改用扫码登录。", true)
        })?;
    let user_id = data["userId"]
        .as_i64()
        .map(|value| value.to_string())
        .or_else(|| data["userId"].as_str().map(|value| value.to_owned()))
        .ok_or_else(|| AppError::new("login", "小米没有返回账号信息，请改用扫码登录。", true))?;
    let c_user_id = data["cUserId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let token = token
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AppError::new("login", "小米没有返回访问令牌，请改用扫码登录。", true))?;
    Ok((user_id, security, token, c_user_id))
}

/// 网页登录回来的数据（location/ssecurity/nonce/userId/cUserId）换成正式会话。
async fn credentials_from_web(data: &serde_json::Value) -> Result<Credentials> {
    let location = data["location"]
        .as_str()
        .filter(|value| value.starts_with("https://"))
        .ok_or_else(AppError::protocol)?;
    let client = reqwest::Client::builder()
        .build()
        .map_err(AppError::network)?;
    let (user_id, security, service_token, c_user_id) = exchange_sts(&client, location).await?;
    Ok(Credentials {
        user_id,
        security,
        service_token,
        region: "cn".into(),
        device_id: uuid::Uuid::new_v4().simple().to_string(),
        service_id: "mijia".into(),
        c_user_id,
    })
}

/// 手机号 + 密码登录（需要图形验证码时把图片回给前端）。
#[tauri::command]
async fn mobile_password_login(
    state: tauri::State<'_, MobileState>,
    user: String,
    password: String,
    captcha: Option<String>,
) -> Result<PasswordOutcome> {
    let user = user.trim().to_owned();
    if user.is_empty() || password.is_empty() {
        return Err(AppError::invalid("请填写小米账号和密码。"));
    }
    let attempt = {
        let cached = state.inner.lock().await.password.take();
        match cached {
            Some(attempt) if attempt.user == user => attempt,
            _ => password_attempt(&user).await?,
        }
    };
    let mut hasher = Md5::new();
    hasher.update(password.as_bytes());
    let hash = format!("{:X}", hasher.finalize());
    let mut form = vec![
        ("user", user.clone()),
        ("hash", hash),
        ("_sign", attempt.sign.clone()),
        ("qs", attempt.qs.clone()),
        ("callback", attempt.callback.clone()),
        ("sid", "mijia".to_owned()),
        ("_json", "true".to_owned()),
        ("_locale", "zh_CN".to_owned()),
    ];
    if let Some(code) = captcha
        .as_ref()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
    {
        form.push(("captcha", code));
    }
    let response = attempt
        .client
        .post("https://account.xiaomi.com/pass/serviceLoginAuth2")
        .form(&form)
        .send()
        .await
        .map_err(AppError::network)?;
    let text = response.text().await.map_err(AppError::network)?;
    let data: serde_json::Value = serde_json::from_str(text.trim_start_matches("&&&START&&&"))
        .map_err(|_| AppError::new("login", "小米返回的数据无法识别，请改用扫码登录。", true))?;
    let code = data["code"].as_i64().unwrap_or(-1);
    if code == 0 {
        if let Some(location) = data["location"].as_str().filter(|value| !value.is_empty()) {
            let (user_id, security, service_token, c_user_id) =
                exchange_sts(&attempt.client, location).await?;
            let credentials = auth::Credentials {
                user_id,
                security,
                service_token,
                region: "cn".into(),
                device_id: uuid::Uuid::new_v4().simple().to_string(),
                service_id: "mijia".into(),
                c_user_id,
            };
            auth::save(&credentials)?;
            let cloud = Arc::new(Cloud::new(credentials)?);
            let session = cloud.credentials.view();
            let mut inner = state.inner.lock().await;
            inner.cloud = Some(cloud);
            inner.homes.clear();
            inner.password = None;
            inner.login = None;
            if let Ok(mut devices) = state.devices.write() {
                devices.clear();
            }
            return Ok(PasswordOutcome::Ok { session });
        }
    }
    if data["notificationUrl"].is_string() {
        state.inner.lock().await.password = Some(attempt);
        return Ok(PasswordOutcome::Verify {
            message: "这个账号要求短信或手机确认，请改用扫码登录。".into(),
        });
    }
    let image = captcha_image(&attempt.client).await.unwrap_or_default();
    state.inner.lock().await.password = Some(attempt);
    if image.is_empty() {
        return Ok(PasswordOutcome::Verify {
            message: format!(
                "登录未完成：{}",
                data["desc"].as_str().unwrap_or("请改用扫码登录。")
            ),
        });
    }
    Ok(PasswordOutcome::NeedCaptcha { image })
}

/// 某一路的清晰度切换。
#[tauri::command]
async fn mobile_monitor_quality(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    generation: u64,
    id: String,
    did: String,
    quality: String,
) -> Result<()> {
    state
        .registry
        .command(
            &home_id,
            generation,
            &id,
            &did,
            crate::camera::media_control::Operation::Quality { quality },
        )
        .await
        .map(|_| ())
}

/// 大画面里的云台方向键（左/右/上/下）。
#[tauri::command]
async fn mobile_monitor_ptz(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    generation: u64,
    id: String,
    did: String,
    direction: String,
) -> Result<()> {
    state
        .registry
        .command(
            &home_id,
            generation,
            &id,
            &did,
            crate::camera::media_control::Operation::Ptz { direction },
        )
        .await
        .map(|_| ())
}

/// 存储卡录像索引（回放用）。
#[tauri::command]
async fn mobile_recordings(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    generation: u64,
    id: String,
    did: String,
) -> Result<Vec<crate::camera::rdt::Clip>> {
    let reply = state
        .registry
        .command(
            &home_id,
            generation,
            &id,
            &did,
            crate::camera::media_control::Operation::Recordings,
        )
        .await?;
    Ok(reply.clips.unwrap_or_default())
}

/// 开始播放某段存储卡录像。
#[tauri::command]
async fn mobile_playback(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    generation: u64,
    id: String,
    did: String,
    start: u64,
    channel: u32,
) -> Result<()> {
    state
        .registry
        .command(
            &home_id,
            generation,
            &id,
            &did,
            crate::camera::media_control::Operation::Playback {
                start,
                channel,
                offset: 0,
                speed: 1,
            },
        )
        .await
        .map(|_| ())
}

/// 从回放切回实时画面。
#[tauri::command]
async fn mobile_live(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    generation: u64,
    id: String,
    did: String,
) -> Result<()> {
    state
        .registry
        .command(
            &home_id,
            generation,
            &id,
            &did,
            crate::camera::media_control::Operation::Live,
        )
        .await
        .map(|_| ())
}

/// 对讲开关：开启后才能发送麦克风音频包。
#[tauri::command]
async fn mobile_monitor_talk(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    generation: u64,
    id: String,
    did: String,
    enabled: bool,
) -> Result<()> {
    state
        .registry
        .command(
            &home_id,
            generation,
            &id,
            &did,
            crate::camera::media_control::Operation::Talk { enabled },
        )
        .await
        .map(|_| ())
}

/// 手机麦克风采集到的音频包（G.711 A-law，8k）。
#[tauri::command]
async fn mobile_monitor_mic(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    generation: u64,
    id: String,
    did: String,
    packet: String,
) -> Result<()> {
    let bytes = B64
        .decode(packet)
        .map_err(|_| AppError::invalid("麦克风音频包无效。"))?;
    state
        .registry
        .command(
            &home_id,
            generation,
            &id,
            &did,
            crate::camera::media_control::Operation::Microphone { packet: bytes },
        )
        .await
        .map(|_| ())
}

/// 手机端全屏：真正把 Activity 转成横屏/竖屏。
/// WebView 的 Screen Orientation API 需要元素全屏权限，Tauri 的 WebView 不支持，
/// 所以直接调用 Android 的 setRequestedOrientation。
#[tauri::command]
async fn mobile_set_orientation(app: tauri::AppHandle, landscape: bool) -> Result<()> {
    #[cfg(target_os = "android")]
    {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            let _ = tx.send(set_android_orientation(landscape));
        })
        .map_err(|_| AppError::protocol())?;
        rx.recv_timeout(Duration::from_secs(2))
            .map_err(|_| AppError::protocol())??;
        return Ok(());
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (&app, landscape);
        Ok(())
    }
}

#[cfg(target_os = "android")]
fn set_android_orientation(landscape: bool) -> Result<()> {
    use jni::objects::{JClass, JObject, JValue};
    let context = ndk_context::android_context();
    // SAFETY: ndk-context 提供的 JavaVM 在整个进程生命周期内有效。
    let vm = unsafe { jni::JavaVM::from_raw(context.vm().cast()) }
        .map_err(|_| AppError::new("orientation", "横屏切换失败：取 JavaVM", true))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|_| AppError::new("orientation", "横屏切换失败：挂载线程", true))?;
    let fail = |env: &mut jni::JNIEnv, stage: &str| {
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_describe();
        }
        let _ = env.exception_clear();
        AppError::new("orientation", format!("横屏切换失败：{stage}"), true)
    };
    // ndk-context 里存的是 ApplicationContext，不能调 Activity 的方法；
    // 用它的 ClassLoader 加载 MainActivity（直接 FindClass 在原生线程上找不到应用类），
    // 再调用静态方法操作当前 Activity。
    let app = unsafe { JObject::from_raw(context.context().cast()) };
    let loader = env
        .call_method(&app, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
        .and_then(|value| value.l())
        .map_err(|_| fail(&mut env, "取 ClassLoader"))?;
    let name = env
        .new_string("io.mijiadesktop.monitor.MainActivity")
        .map_err(|_| fail(&mut env, "构造类名"))?;
    let class = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&JObject::from(name))],
        )
        .and_then(|value| value.l())
        .map_err(|_| fail(&mut env, "加载 MainActivity"))?;
    let class = unsafe { JClass::from_raw(class.as_raw()) };
    env.call_static_method(
        class,
        "setLandscape",
        "(Z)V",
        &[JValue::Bool(u8::from(landscape))],
    )
    .map_err(|_| fail(&mut env, "调用 setLandscape"))?;
    Ok(())
}

/// 家庭下载站镜像：按发布包名镜像每一个 Release 附件，国内通常比 GitHub 附件 CDN 快。
/// 公开分享码是 URL 的一部分，不是凭证。
const SITE_HOST: &str = "fcbox-apk-center.app.workbuddy.host";
const SITE_SHARECODE: &str = "53XWPMSNJ2";
/// GitHub Pages 备用镜像（同一仓库的 Pages 站点），主站快照未发布时兜底。
const PAGES_BASE: &str = "https://chuyl666.github.io/fcbox-download";
const PAGES_HOST: &str = "chuyl666.github.io";
fn site_url(name: &str) -> String {
    format!("https://{SITE_HOST}/gh/{name}?sharecode={SITE_SHARECODE}")
}
fn pages_url(name: &str) -> String {
    format!("{PAGES_BASE}/gh/{name}")
}
/// 下载源只允许 GitHub 直链、家庭下载站镜像或 Pages 备用镜像，避免被当成任意文件下载器。
fn trusted_update_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else { return false };
    parsed.scheme() == "https"
        && matches!(
            parsed.host_str(),
            Some("github.com" | SITE_HOST | PAGES_HOST)
        )
}

/// 版本清单：一个几百字节的 JSON，走 raw CDN / 码云裸文件，比 GitHub Release 接口快得多，
/// 也不会被 api.github.com 每小时 60 次的匿名限额卡住。清单拉不到才退回 Release 接口。
const MANIFEST_URLS: [&str; 2] = [
    "https://raw.githubusercontent.com/chuYL666/mijia-win/main/android-latest.json",
    "https://gitee.com/CHUYONGLIN/mihome-wins/raw/main/android-latest.json",
];

/// 读清单判断有没有新版本。返回 None 表示所有清单源都不可用，交给 Release 接口兜底。
async fn manifest_update(client: &reqwest::Client, current: &str) -> Option<UpdateInfo> {
    let current_version = parse_version(current).unwrap_or((0, 0, 0));
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    for base in MANIFEST_URLS {
        // 加时间戳避开 CDN 缓存，刚发的新版本能立刻看到。
        let url = format!("{base}?t={stamp}");
        let Ok(response) = client.get(&url).send().await else {
            continue;
        };
        if !response.status().is_success() {
            continue;
        }
        let Ok(value) = response.json::<serde_json::Value>().await else {
            continue;
        };
        let Some(version_text) = value["version"].as_str() else {
            continue;
        };
        let Some(version) = parse_version(version_text) else {
            continue;
        };
        if version <= current_version {
            return Some(UpdateInfo {
                has_update: false,
                version: current.to_owned(),
                notes: String::new(),
                apk_url: None,
                pages_url: None,
                github_url: None,
                size: None,
                sha256: None,
            });
        }
        let github_url = value["githubUrl"].as_str().unwrap_or("").to_owned();
        if !trusted_update_url(&github_url) {
            continue;
        }
        let asset_name = value["assetName"].as_str().unwrap_or("").to_owned();
        let mirror_url = value["mirrorUrl"]
            .as_str()
            .filter(|url| trusted_update_url(url))
            .map(str::to_owned)
            .unwrap_or_else(|| site_url(&asset_name));
        let pages_url = value["mirrorPagesUrl"]
            .as_str()
            .filter(|url| trusted_update_url(url))
            .map(str::to_owned)
            .unwrap_or_else(|| pages_url(&asset_name));
        return Some(UpdateInfo {
            has_update: true,
            version: format!("{}.{}.{}", version.0, version.1, version.2),
            notes: value["notes"]
                .as_str()
                .unwrap_or("")
                .trim()
                .chars()
                .take(600)
                .collect(),
            apk_url: Some(mirror_url),
            pages_url: Some(pages_url),
            github_url: Some(github_url),
            size: value["size"].as_u64(),
            sha256: value["sha256"].as_str().map(str::to_owned),
        });
    }
    None
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateInfo {
    has_update: bool,
    version: String,
    notes: String,
    apk_url: Option<String>,
    /// Pages 备用镜像：主站快照未发布、镜像 404 时的中间回退源。
    pages_url: Option<String>,
    /// 备用下载源：主源（下载站镜像）受阻时回退到 GitHub 直链。
    github_url: Option<String>,
    size: Option<u64>,
    sha256: Option<String>,
}

/// 从 `android-v0.4.0` / `米家九宫格-v0.4.0-....apk` 里取出语义版本。
fn parse_version(text: &str) -> Option<(u64, u64, u64)> {
    let lower = text.to_ascii_lowercase();
    for token in lower.split(|c: char| !(c.is_ascii_digit() || c == '.')) {
        if !token.contains('.') {
            continue;
        }
        let parts: Vec<&str> = token.split('.').filter(|part| !part.is_empty()).collect();
        if parts.len() < 2 {
            continue;
        }
        let Ok(major) = parts[0].parse::<u64>() else { continue };
        let Ok(minor) = parts[1].parse::<u64>() else { continue };
        let patch = parts.get(2).and_then(|part| part.parse::<u64>().ok()).unwrap_or(0);
        return Some((major, minor, patch));
    }
    None
}

/// 扫描 GitHub Release 里最新的 APK 附件。发布一个带 .apk 的 Release 就能推送更新。
#[tauri::command]
async fn mobile_check_update(current: String) -> Result<UpdateInfo> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("mijia-monitor-android")
        .build()
        .map_err(|error| AppError::new("updateCheck", format!("检查更新失败：{error}"), true))?;
    // 先读轻量清单：快，也不吃 GitHub 接口的匿名限额。
    if let Some(info) = manifest_update(&client, &current).await {
        return Ok(info);
    }
    let response = client
        .get("https://api.github.com/repos/chuYL666/mijia-win/releases?per_page=30")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|error| AppError::new("updateCheck", format!("检查更新失败：{error}"), true))?;
    if !response.status().is_success() {
        return Err(AppError::new(
            "updateCheck",
            format!("更新服务返回 HTTP {}", response.status()),
            true,
        ));
    }
    let releases: Vec<serde_json::Value> = response
        .json()
        .await
        .map_err(|error| AppError::new("updateCheck", format!("更新数据无法解析：{error}"), true))?;
    let current_version = parse_version(&current).unwrap_or((0, 0, 0));
    let mut best: Option<((u64, u64, u64), String, String, String, String, String, u64, Option<String>)> = None;
    for release in releases {
        if release["draft"].as_bool().unwrap_or(false) {
            continue;
        }
        let tag = release["tag_name"].as_str().unwrap_or("");
        let notes = release["body"]
            .as_str()
            .unwrap_or("")
            .trim()
            .chars()
            .take(600)
            .collect::<String>();
        let Some(assets) = release["assets"].as_array() else { continue };
        for asset in assets {
            let name = asset["name"].as_str().unwrap_or("");
            if !name.to_ascii_lowercase().ends_with(".apk") {
                continue;
            }
            let Some(version) = parse_version(tag).or_else(|| parse_version(name)) else {
                continue;
            };
            if version <= current_version {
                continue;
            }
            let Some(github_url) = asset["browser_download_url"].as_str() else {
                continue;
            };
            let size = asset["size"].as_u64().unwrap_or(0);
            let sha256 = asset["digest"]
                .as_str()
                .and_then(|digest| digest.strip_prefix("sha256:"))
                .map(str::to_owned);
            // 主源走下载站镜像（国内更快），Pages 备用镜像居中，GitHub 直链兜底。
            let mirror_url = site_url(name);
            let pages_url = pages_url(name);
            if best.as_ref().is_none_or(|entry| version > entry.0) {
                best = Some((
                    version,
                    format!("{}.{}.{}", version.0, version.1, version.2),
                    notes.clone(),
                    mirror_url,
                    pages_url,
                    github_url.to_owned(),
                    size,
                    sha256,
                ));
            }
        }
    }
    if let Some((_, version, notes, apk_url, pages_url, github_url, size, sha256)) = best {
        Ok(UpdateInfo {
            has_update: true,
            version,
            notes,
            apk_url: Some(apk_url),
            pages_url: Some(pages_url),
            github_url: Some(github_url),
            size: Some(size),
            sha256,
        })
    } else {
        Ok(UpdateInfo {
            has_update: false,
            version: current,
            notes: String::new(),
            apk_url: None,
            pages_url: None,
            github_url: None,
            size: None,
            sha256: None,
        })
    }
}

/// 从单个源流式下载安装包并上报进度；HTTP 错误或流中断都返回错误，由调用方换源。
async fn fetch_update_bytes(
    client: &reqwest::Client,
    app: &tauri::AppHandle,
    url: &str,
) -> Result<Vec<u8>> {
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|error| AppError::new("updateDownload", format!("下载失败：{error}"), true))?;
    if !response.status().is_success() {
        return Err(AppError::new(
            "updateDownload",
            format!("下载失败：HTTP {}", response.status()),
            true,
        ));
    }
    let total = response.content_length().unwrap_or(0);
    let mut downloaded: u64 = 0;
    let mut stream = response.bytes_stream();
    let mut collected: Vec<u8> = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| {
            AppError::new("updateDownload", format!("下载中断：{error}"), true)
        })?;
        downloaded += chunk.len() as u64;
        collected.extend_from_slice(chunk.as_ref());
        let percent = if total > 0 {
            ((downloaded as f64 / total as f64) * 100.0).round().clamp(0.0, 100.0) as u64
        } else {
            0
        };
        let _ = app.emit(
            "mobile-update-progress",
            serde_json::json!({ "downloaded": downloaded, "total": total, "percent": percent }),
        );
    }
    Ok(collected)
}

/// 下载 APK 到应用缓存目录。回退顺序：下载站镜像 → Pages 备用镜像 → GitHub 直链；
/// 下载源只允许受信任的 HTTPS 地址。
#[tauri::command]
async fn mobile_download_update(
    app: tauri::AppHandle,
    url: String,
    pages_url: Option<String>,
    fallback_url: Option<String>,
    expected_sha256: Option<String>,
) -> Result<String> {
    if !trusted_update_url(&url) {
        return Err(AppError::new("updateDownload", "更新地址不受信任。", true));
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(180))
        .user_agent("mijia-monitor-android")
        .build()
        .map_err(|error| AppError::new("updateDownload", format!("下载失败：{error}"), true))?;
    let mut sources = vec![url.clone()];
    let mut push_source = |candidate: &str, sources: &mut Vec<String>| {
        if trusted_update_url(candidate) && !sources.iter().any(|existing| existing == candidate) {
            sources.push(candidate.to_owned());
        }
    };
    if let Some(pages) = pages_url.as_deref() {
        push_source(pages, &mut sources);
    }
    if let Some(fallback) = fallback_url.as_deref() {
        push_source(fallback, &mut sources);
    }
    let mut failure: Option<AppError> = None;
    let mut bytes: Option<Vec<u8>> = None;
    for (index, source) in sources.iter().enumerate() {
        if index > 0 {
            let _ = app.emit(
                "mobile-update-progress",
                serde_json::json!({ "downloaded": 0, "total": 0, "percent": 0, "message": "主源下载受阻，正在切换备用源…" }),
            );
        }
        match fetch_update_bytes(&client, &app, source).await {
            Ok(data) if data.len() >= 1_000_000 => {
                bytes = Some(data);
                break;
            }
            Ok(_) => {
                failure.get_or_insert_with(|| AppError::new("updateDownload", "下载到的安装包不完整。", true));
            }
            Err(error) => {
                failure = Some(error);
            }
        }
    }
    let bytes = bytes.ok_or_else(|| failure.unwrap_or_else(|| AppError::new("updateDownload", "下载失败，请检查网络后重试。", true)))?;
    if let Some(expected) = expected_sha256.filter(|value| !value.trim().is_empty()) {
        let actual = format!(
            "{:x}",
            <sha2::Sha256 as sha2::Digest>::digest(bytes.as_slice())
        );
        if !actual.eq_ignore_ascii_case(expected.trim()) {
            return Err(AppError::new(
                "updateDownload",
                "安装包校验失败，请稍后重试。",
                true,
            ));
        }
    }
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| AppError::new("updateDownload", format!("缓存目录不可用：{error}"), true))?
        .join("updates");
    std::fs::create_dir_all(&dir)
        .map_err(|error| AppError::new("updateDownload", format!("缓存目录不可用：{error}"), true))?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let path = dir.join(format!("mijia-monitor-{stamp}.apk"));
    std::fs::write(&path, bytes.as_slice())
        .map_err(|error| AppError::new("updateDownload", format!("写入安装包失败：{error}"), true))?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
async fn mobile_install_update(path: String) -> Result<bool> {
    #[cfg(target_os = "android")]
    {
        return install_android_apk(path);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = path;
        Err(AppError::new(
            "updateInstall",
            "只有安卓端支持应用内安装更新。",
            false,
        ))
    }
}

#[cfg(target_os = "android")]
fn install_android_apk(path: String) -> Result<bool> {
    use jni::objects::{JClass, JObject, JValue};
    let context = ndk_context::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(context.vm().cast()) }
        .map_err(|_| AppError::new("updateInstall", "安装失败：取 JavaVM", true))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|_| AppError::new("updateInstall", "安装失败：挂载线程", true))?;
    let fail = |env: &mut jni::JNIEnv, stage: &str| {
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_describe();
        }
        let _ = env.exception_clear();
        AppError::new("updateInstall", format!("安装失败：{stage}"), true)
    };
    let app = unsafe { JObject::from_raw(context.context().cast()) };
    let loader = env
        .call_method(&app, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
        .and_then(|value| value.l())
        .map_err(|_| fail(&mut env, "取 ClassLoader"))?;
    let name = env
        .new_string("io.mijiadesktop.monitor.MainActivity")
        .map_err(|_| fail(&mut env, "构造类名"))?;
    let class = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&JObject::from(name))],
        )
        .and_then(|value| value.l())
        .map_err(|_| fail(&mut env, "加载 MainActivity"))?;
    let class = unsafe { JClass::from_raw(class.as_raw()) };
    let path = env
        .new_string(path)
        .map_err(|_| fail(&mut env, "构造安装路径"))?;
    let result = env
        .call_static_method(
            class,
            "installApk",
            "(Ljava/lang/String;)Z",
            &[JValue::Object(&JObject::from(path))],
        )
        .map_err(|_| fail(&mut env, "调用 installApk"))?;
    result
        .z()
        .map_err(|_| AppError::new("updateInstall", "安装器返回无效结果。", true))
}

#[tauri::command]
async fn mobile_start_login(state: tauri::State<'_, MobileState>) -> Result<QrView> {
    let (attempt, view) = LoginAttempt::start("cn").await?;
    state.inner.lock().await.login = Some(Arc::new(attempt));
    Ok(view)
}

#[tauri::command]
async fn mobile_cancel_login(state: tauri::State<'_, MobileState>, attempt_id: String) -> Result<()> {
    let mut inner = state.inner.lock().await;
    if inner.login.as_ref().is_some_and(|login| login.id == attempt_id) {
        inner.login = None;
    }
    Ok(())
}

static WEB_LOGIN_ACTIVE: AtomicBool = AtomicBool::new(false);

/// 打开小米官方登录页（可用手机验证码、密码或扫码），登录成功后自动取回凭据。
#[tauri::command]
async fn mobile_web_login(app: tauri::AppHandle) -> Result<()> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(AppError::protocol)?;
    let url =
        tauri::Url::parse("https://account.xiaomi.com/pass/serviceLogin?sid=mijia&_locale=zh_CN")
            .map_err(|_| AppError::protocol())?;
    WEB_LOGIN_ACTIVE.store(true, Ordering::Relaxed);
    window
        .navigate(url)
        .map_err(|_| AppError::new("login", "无法打开小米登录页。", true))?;
    tauri::async_runtime::spawn(async move {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(300);
        let script = web_login_script();
        loop {
            if !WEB_LOGIN_ACTIVE.load(Ordering::Relaxed) {
                return;
            }
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.eval(&script);
            }
            tokio::time::sleep(Duration::from_millis(1200)).await;
        }
        if WEB_LOGIN_ACTIVE.swap(false, Ordering::Relaxed) {
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(url) = tauri::Url::parse("http://tauri.localhost/?login=fail") {
                    let _ = window.navigate(url);
                }
            }
        }
    });
    Ok(())
}

/// 前端从登录页带回来的数据，换取正式的米家会话。
#[tauri::command]
async fn mobile_web_login_finish(
    state: tauri::State<'_, MobileState>,
    payload: String,
) -> Result<SessionView> {
    WEB_LOGIN_ACTIVE.store(false, Ordering::Relaxed);
    let text = decode_login_payload(&payload).ok_or_else(AppError::protocol)?;
    let data: serde_json::Value = serde_json::from_str(&text).map_err(|_| AppError::protocol())?;
    let credentials = credentials_from_web(&data).await?;
    auth::save(&credentials)?;
    let cloud = Arc::new(Cloud::new(credentials)?);
    let session = cloud.credentials.view();
    let mut inner = state.inner.lock().await;
    inner.cloud = Some(cloud);
    inner.homes.clear();
    inner.login = None;
    if let Ok(mut devices) = state.devices.write() {
        devices.clear();
    }
    Ok(session)
}

fn decode_login_payload(raw: &str) -> Option<String> {
    String::from_utf8(B64.decode(raw).ok()?).ok()
}

fn web_login_script() -> String {
    r#"(function(){
  if (window.__mjLogin) { return; }
  window.__mjLogin = 1;
  var host = location.hostname || "";
  if (host === "127.0.0.1" || host === "localhost" || host === "tauri.localhost") { return; }
  var text = (document.body && document.body.innerText) ? document.body.innerText.replace(/^\s+/, "") : "";
  var start = text.indexOf("{");
  var raw = start >= 0 ? text.slice(start) : "";
  if (host === "account.xiaomi.com" && location.pathname.indexOf("/pass/serviceLogin") === 0 && raw) {
    try {
      var data = JSON.parse(raw.replace(/&&&\s*$/, ""));
      var security = data && (data.ssecurity || data.psecurity || data.security);
      if (data && data.location && security) {
        var slim = JSON.stringify({ location: data.location, ssecurity: security, nonce: data.nonce, userId: data.userId, cUserId: data.cUserId });
        location.href = "http://tauri.localhost/?login=data&d=" + encodeURIComponent(btoa(unescape(encodeURIComponent(slim))));
        return;
      }
    } catch (error) {}
    location.replace("https://account.xiaomi.com/pass/serviceLogin?sid=mijia&_locale=zh_CN");
    return;
  }
  if (host === "account.xiaomi.com") { return; }
  if (host.indexOf("xiaomi.com") >= 0 || host.indexOf("mijia.tech") >= 0) {
    location.href = "https://account.xiaomi.com/pass/serviceLogin?sid=mijia&_json=true&_locale=zh_CN";
  }
})();"#
        .to_owned()
}

#[tauri::command]
async fn mobile_poll_login(
    state: tauri::State<'_, MobileState>,
    attempt_id: String,
) -> Result<PollView> {
    let attempt = {
        let inner = state.inner.lock().await;
        inner
            .login
            .as_ref()
            .filter(|login| login.id == attempt_id)
            .cloned()
            .ok_or_else(AppError::stale)?
    };
    let _guard = attempt
        .poll_lock
        .try_lock()
        .map_err(|_| AppError::new("busy", "正在确认扫码结果，请稍候。", true))?;
    let result = attempt.poll().await?;
    let mut inner = state.inner.lock().await;
    if inner.login.as_ref().is_some_and(|login| login.id != attempt_id) {
        return Err(AppError::stale());
    }
    match result {
        PollResult::Pending => Ok(PollView {
            status: "pending".into(),
            session: None,
        }),
        PollResult::Expired => {
            inner.login = None;
            Ok(PollView {
                status: "expired".into(),
                session: None,
            })
        }
        PollResult::Success(credentials, _pass_token) => {
            auth::save(&credentials)?;
            let cloud = Arc::new(Cloud::new(credentials)?);
            let session = cloud.credentials.view();
            inner.login = None;
            inner.cloud = Some(cloud);
            inner.homes.clear();
            if let Ok(mut devices) = state.devices.write() {
                devices.clear();
            }
            Ok(PollView {
                status: "success".into(),
                session: Some(session),
            })
        }
    }
}

#[tauri::command]
async fn mobile_logout(state: tauri::State<'_, MobileState>) -> Result<()> {
    state.registry.stop_all();
    let mut inner = state.inner.lock().await;
    inner.cloud = None;
    inner.login = None;
    inner.homes.clear();
    if let Ok(mut devices) = state.devices.write() {
        devices.clear();
    }
    auth::delete()
}

#[tauri::command]
async fn mobile_homes(
    state: tauri::State<'_, MobileState>,
    force: Option<bool>,
) -> Result<Vec<Home>> {
    let cloud = state.cloud().await?;
    if !force.unwrap_or(false) {
        let cached = state.inner.lock().await.homes.clone();
        if !cached.is_empty() {
            return Ok(cached);
        }
    }
    let homes = cloud.homes().await?;
    state.inner.lock().await.homes = homes.clone();
    Ok(homes)
}

/// 全屋设备清单：看板统计和后续设备控制都从这里取，只读缓存里的家庭快照。
#[tauri::command]
async fn mobile_devices(
    state: tauri::State<'_, MobileState>,
    home_id: String,
) -> Result<Vec<Device>> {
    let cloud = state.cloud().await?;
    let home = state.home(&home_id, &cloud).await?;
    Ok(devices_with_shared(&cloud, &home, false).await?)
}

/// 设备控制面板：按公开 MIoT 描述拼出服务/属性目录，并回读当前值。
/// 供移动端详情页渲染开关、滑杆、模式选择与动作按钮。
#[tauri::command]
async fn mobile_panel(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    did: String,
) -> Result<DevicePanel> {
    let cloud = state.cloud().await?;
    let device = state.find_device(&cloud, &home_id, &did).await?;
    let mut panel = state.specs.panel(&device).await?;
    let rows = cloud.read_panel_properties(&panel).await?;
    crate::spec::apply_reads(&mut panel, &rows);
    Ok(panel)
}

/// 写单个属性：开关、亮度、温度、位置等都走这条链路。
#[tauri::command]
async fn mobile_set_property(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    did: String,
    siid: u32,
    piid: u32,
    value: serde_json::Value,
) -> Result<()> {
    let cloud = state.cloud().await?;
    let device = state.find_device(&cloud, &home_id, &did).await?;
    if device.shared_read_only {
        return Err(AppError::new(
            "permissionDenied",
            "当前设备或共享权限不允许修改。",
            false,
        ));
    }
    let panel = state.specs.panel(&device).await?;
    cloud.write_panel_property(&panel, siid, piid, value).await?;
    Ok(())
}

/// 调用设备动作（如窗帘开/关/停、场景执行等）。
#[tauri::command]
async fn mobile_run_action(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    did: String,
    siid: u32,
    aiid: u32,
    inputs: Vec<serde_json::Value>,
) -> Result<serde_json::Value> {
    let cloud = state.cloud().await?;
    let device = state.find_device(&cloud, &home_id, &did).await?;
    if device.shared_read_only {
        return Err(AppError::new(
            "permissionDenied",
            "当前设备或共享权限不允许修改。",
            false,
        ));
    }
    let panel = state.specs.panel(&device).await?;
    Ok(cloud.panel_action(&panel, siid, aiid, inputs).await?)
}

/// 清单内联快捷开关：返回每台设备主电源开关的定位信息与当前值。
/// 找不到可内联开关的设备不返回，前端退化为点击进详情面板。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutState {
    pub did: String,
    pub siid: u32,
    pub piid: u32,
    /// 读不到就是 `None`，前端显示“未知”，绝不能当成“关”画出来。
    pub on: Option<bool>,
    pub writable: bool,
}

/// 主电源开关：只认名字明确是开关、且可写的布尔属性。
/// 摄像头、音箱、体脂秤这些设备也有布尔属性（移动侦测、静音、开关机），
/// 以前“退回第一个布尔属性”会把它们硬渲染成电源开关，看着全是一排“关”。
fn find_main_switch(panel: &DevicePanel) -> Option<(u32, u32, bool)> {
    const SWITCH_NAMES: [&str; 5] = ["switch", "on", "power", "switch-status", "power-on"];
    for service in &panel.services {
        for property in &service.properties {
            if property.format != "bool" {
                continue;
            }
            if !SWITCH_NAMES.contains(&property.name.as_str()) {
                continue;
            }
            if property.access.iter().any(|access| access == "write") {
                return Some((property.siid, property.piid, true));
            }
        }
    }
    None
}

/// 读一台设备的主开关。只请求这一个属性：面板全量读会把几十个属性打包下发，
/// 电量插座这类设备一次答不完或被拒，开关值就被读成空、在清单里显示成“关”。
async fn read_shortcut(
    cloud: &Arc<Cloud>,
    specs: &SpecRepository,
    device: &Device,
) -> Option<ShortcutState> {
    // 摄像头没有“电源通断”这回事，它的 bool 属性是开关机/看家/侦测之类，
    // 画成电源开关只会误导，所以监控类设备一律不给行尾开关。
    if crate::monitor::eligible(device) {
        return None;
    }
    let panel = specs.panel(device).await.ok()?;
    let (siid, piid, writable) = find_main_switch(&panel)?;
    let params = vec![serde_json::json!({
        "did": panel.control_did(),
        "siid": siid,
        "piid": piid,
    })];
    let mut on = None;
    // 偶发一次读失败不必让整行显示未知，重试一次再放弃。
    for _ in 0..2 {
        if let Ok(rows) = cloud.read(params.clone()).await {
            on = rows
                .iter()
                .find(|row| {
                    row["siid"] == siid && row["piid"] == piid && row["code"] == 0
                })
                .and_then(|row| row["value"].as_bool());
            if on.is_some() {
                break;
            }
        }
    }
    // 读不到真实状态就不给行尾开关：与其画一个假的“关”，不如退回“在线”文字，
    // 用户点进详情仍然能控制。
    let on = on?;
    Some(ShortcutState {
        did: device.did.clone(),
        siid,
        piid,
        on: Some(on),
        writable: writable && !device.shared_read_only,
    })
}

#[tauri::command]
async fn mobile_shortcuts(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    dids: Vec<String>,
) -> Result<Vec<ShortcutState>> {
    let cloud = state.cloud().await?;
    let home = state.home(&home_id, &cloud).await?;
    // 一次拿全量设备清单，避免每台设备都重新拉一遍家庭下的设备列表。
    let all = devices_with_shared(&cloud, &home, false).await?;
    let mut targets = Vec::new();
    for did in dids {
        if let Some(device) = all.iter().find(|device| device.did == did) {
            targets.push(device.clone());
        }
    }
    if targets.is_empty() {
        return Ok(Vec::new());
    }
    let specs = state.specs.clone();
    let mut stream = futures_util::stream::iter(targets)
        .map(|device| {
            let cloud = cloud.clone();
            let specs = specs.clone();
            async move { read_shortcut(&cloud, &specs, &device).await }
        })
        .buffer_unordered(6);
    let mut out = Vec::new();
    while let Some(item) = stream.next().await {
        if let Some(item) = item {
            out.push(item);
        }
    }
    Ok(out)
}

#[tauri::command]
async fn mobile_cameras(
    state: tauri::State<'_, MobileState>,
    home_id: String,
) -> Result<Vec<Device>> {
    let cloud = state.cloud().await?;
    let home = state.home(&home_id, &cloud).await?;
    let mut devices = devices_with_shared(&cloud, &home, true).await?;
    devices.retain(crate::monitor::eligible);
    Ok(devices)
}

#[tauri::command]
async fn mobile_monitor_create(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    generation: u64,
    dids: Vec<String>,
) -> Result<String> {
    let cloud = state.cloud().await?;
    let home = state.home(&home_id, &cloud).await?;
    let all = devices_with_shared(&cloud, &home, true).await?;
    let mut devices = Vec::new();
    for did in &dids {
        let device = all
            .iter()
            .find(|device| &device.did == did)
            .cloned()
            .ok_or_else(|| AppError::invalid("摄像头不在当前家庭的监控清单里。"))?;
        if !crate::monitor::eligible(&device) {
            return Err(AppError::invalid("所选设备不是普通摄像头。"));
        }
        devices.push(device);
    }
    let generation = generation.max(1);
    let id = state
        .registry
        .create(cloud, home, generation, devices.clone())
        .await?;
    if let Ok(mut store) = state.devices.write() {
        store.insert(id.clone(), devices);
    }
    // 声音按格子单独开关：默认不打开，避免 5 路音频同时回传挤掉视频帧。
    Ok(id)
}

/// 某一路格子的声音开关：打开后摄像头才开始回传音频。
#[tauri::command]
async fn mobile_monitor_listen(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    generation: u64,
    id: String,
    did: String,
    enabled: bool,
) -> Result<()> {
    state
        .registry
        .command(
            &home_id,
            generation,
            &id,
            &did,
            crate::camera::media_control::Operation::Listen { enabled },
        )
        .await
        .map(|_| ())
}

#[tauri::command]
async fn mobile_monitor_read(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    generation: u64,
    id: String,
) -> Result<Vec<Row>> {
    let devices = state
        .devices
        .read()
        .ok()
        .and_then(|store| store.get(&id).cloned())
        .unwrap_or_default();
    // 任何一路摄像头的读取 panic 只能让这一轮读取失败，不能把整个 Tauri
    // 命令线程/进程带崩。前端会继续轮询，坏的那一路自己显示重试。
    let rows = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        state.registry.read(&home_id, generation, &id, &devices)
    })) {
        Ok(result) => result?,
        Err(_) => {
            crate::monitor_log::write(
                "panic",
                format!("mobile_monitor_read caught panic id={id}"),
            );
            return Err(AppError::new(
                "monitorReadPanic",
                "有一路画面读取异常，其他画面会继续播放；请点该路重试。",
                true,
            ));
        }
    };
    // Android 11 的 WebView 92 不能解 HEVC；同一批 HEVC 分片在这里直接交给
    // 原生 ExoPlayer，避免前端再去创建注定 MediaMSEError 的 MSE。
    if state.native_hevc.load(Ordering::Acquire) {
        feed_native_rows(&rows);
    }
    Ok(rows)
}

#[cfg(target_os = "android")]
fn feed_native_rows(rows: &[Row]) {
    for row in rows {
        for event in &row.events {
            if event.state != "media" || event.codec != Some("hevc") {
                continue;
            }
            let Some(data) = event.data.as_deref() else {
                continue;
            };
            let Ok(bytes) = B64.decode(data) else {
                continue;
            };
            let id = format!("{}:{}", row.did, event.lens_id.unwrap_or(0));
            if let Err(error) = native_feed(&id, &bytes, event.stream_revision) {
                crate::monitor_log::write(
                    "native",
                    format!("feed {id} failed: {}", error.message),
                );
            }
        }
    }
}

#[cfg(not(target_os = "android"))]
fn feed_native_rows(_rows: &[Row]) {}

#[cfg(target_os = "android")]
fn native_call<F>(stage: &str, call: F) -> Result<()>
where
    F: FnOnce(&mut jni::JNIEnv, &jni::objects::JClass) -> Result<()>,
{
    use jni::objects::{JObject, JValue};
    let context = ndk_context::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(context.vm().cast()) }
        .map_err(|_| AppError::new("nativeVideo", format!("{stage}：取 JavaVM"), true))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|_| AppError::new("nativeVideo", format!("{stage}：挂载线程"), true))?;
    let fail = |env: &mut jni::JNIEnv, stage: &str| {
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_describe();
        }
        let _ = env.exception_clear();
        AppError::new("nativeVideo", format!("{stage}失败"), true)
    };
    let app = unsafe { JObject::from_raw(context.context().cast()) };
    let loader = env
        .call_method(&app, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
        .and_then(|value| value.l())
        .map_err(|_| fail(&mut env, "取 ClassLoader"))?;
    let name = env
        .new_string("io.mijiadesktop.monitor.MainActivity")
        .map_err(|_| fail(&mut env, "构造类名"))?;
    let class = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&JObject::from(name))],
        )
        .and_then(|value| value.l())
        .map_err(|_| fail(&mut env, "加载 MainActivity"))?;
    let class = unsafe { jni::objects::JClass::from_raw(class.as_raw()) };
    call(&mut env, &class).map_err(|_| fail(&mut env, stage))?;
    Ok(())
}

#[cfg(target_os = "android")]
fn native_feed(id: &str, data: &[u8], revision: u64) -> Result<()> {
    use jni::objects::{JObject, JValue};
    native_call("投递原生视频", |env, class| {
        let id = env
            .new_string(id)
            .map_err(|_| AppError::new("nativeVideo", "构造视频 id", true))?;
        let bytes = env
            .byte_array_from_slice(data)
            .map_err(|_| AppError::new("nativeVideo", "构造视频分片", true))?;
        let bytes = JObject::from(bytes);
        env.call_static_method(
            class,
            "nativeFeed",
            "(Ljava/lang/String;[BJ)V",
            &[
                JValue::Object(&JObject::from(id)),
                JValue::Object(&bytes),
                JValue::Long(revision as i64),
            ],
        )
        .map(|_| ())
        .map_err(|_| AppError::new("nativeVideo", "调用 nativeFeed", true))
    })
}

#[cfg(target_os = "android")]
fn native_bounds(
    id: &str,
    left: f32,
    top: f32,
    width: f32,
    height: f32,
    visible: bool,
) -> Result<()> {
    use jni::objects::{JObject, JValue};
    native_call("布局原生视频", |env, class| {
        let id = env
            .new_string(id)
            .map_err(|_| AppError::new("nativeVideo", "构造视频 id", true))?;
        env.call_static_method(
            class,
            "nativeBounds",
            "(Ljava/lang/String;FFFFZ)V",
            &[
                JValue::Object(&JObject::from(id)),
                JValue::Float(left),
                JValue::Float(top),
                JValue::Float(width),
                JValue::Float(height),
                JValue::Bool(u8::from(visible)),
            ],
        )
        .map(|_| ())
        .map_err(|_| AppError::new("nativeVideo", "调用 nativeBounds", true))
    })
}

#[cfg(target_os = "android")]
fn native_close(id: &str) -> Result<()> {
    use jni::objects::{JObject, JValue};
    native_call("关闭原生视频", |env, class| {
        let id = env
            .new_string(id)
            .map_err(|_| AppError::new("nativeVideo", "构造视频 id", true))?;
        env.call_static_method(
            class,
            "nativeClose",
            "(Ljava/lang/String;)V",
            &[JValue::Object(&JObject::from(id))],
        )
        .map(|_| ())
        .map_err(|_| AppError::new("nativeVideo", "调用 nativeClose", true))
    })
}

#[cfg(target_os = "android")]
fn native_audio_call(enabled: bool) -> Result<()> {
    use jni::objects::JValue;
    native_call("切换通话音频模式", |env, class| {
        env.call_static_method(
            class,
            "setCallAudio",
            "(Z)V",
            &[JValue::Bool(u8::from(enabled))],
        )
        .map(|_| ())
        .map_err(|_| AppError::new("nativeVideo", "调用 setCallAudio", true))
    })
}

#[tauri::command]
fn mobile_native_mode(state: tauri::State<'_, MobileState>, enabled: bool) {
    state.native_hevc.store(enabled, Ordering::Release);
}

#[tauri::command]
fn mobile_native_bounds(
    id: String,
    left: f64,
    top: f64,
    width: f64,
    height: f64,
    visible: bool,
) -> Result<()> {
    #[cfg(target_os = "android")]
    {
        native_bounds(
            &id,
            left as f32,
            top as f32,
            width as f32,
            height as f32,
            visible,
        )?;
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (id, left, top, width, height, visible);
    }
    Ok(())
}

#[tauri::command]
fn mobile_native_close(id: String) -> Result<()> {
    #[cfg(target_os = "android")]
    {
        native_close(&id)?;
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = id;
    }
    Ok(())
}

#[tauri::command]
fn mobile_audio_call(enabled: bool) -> Result<()> {
    #[cfg(target_os = "android")]
    {
        native_audio_call(enabled)?;
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = enabled;
    }
    Ok(())
}

#[tauri::command]
async fn mobile_monitor_retry(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    generation: u64,
    id: String,
    did: String,
) -> Result<()> {
    let device = state
        .devices
        .read()
        .map_err(|_| AppError::stale())?
        .get(&id)
        .and_then(|devices| devices.iter().find(|device| device.did == did))
        .cloned()
        .ok_or_else(AppError::stale)?;
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        state.registry.retry(&home_id, generation, &id, &did, &device)
    })) {
        Ok(result) => result,
        Err(_) => {
            crate::monitor_log::write(
                "panic",
                format!("mobile_monitor_retry caught panic did={did}"),
            );
            Err(AppError::new(
                "monitorRetryPanic",
                "这一路重连异常，其他画面不受影响；请再点一次重试。",
                true,
            ))
        }
    }
}

#[tauri::command]
fn mobile_monitor_stop(
    state: tauri::State<'_, MobileState>,
    home_id: String,
    generation: u64,
    id: String,
) {
    state.registry.stop(&home_id, generation, &id);
    if let Ok(mut store) = state.devices.write() {
        store.remove(&id);
    }
}

#[tauri::command]
fn mobile_monitor_log(did: String, limit: Option<usize>) -> Vec<String> {
    crate::monitor_log::recent(&did, limit.unwrap_or(40))
}

/// 启动时清掉缓存目录里历史下载的旧安装包，只保留本次运行需要的文件。
fn cleanup_stale_updates(app: &tauri::AppHandle) {
    let Ok(dir) = app.path().app_cache_dir() else { return };
    let dir = dir.join("updates");
    let Ok(entries) = std::fs::read_dir(&dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) == Some("apk") {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// 诊断用启动日志。安卓端的启动进度与崩溃堆栈都追加到应用私有目录的
/// boot.log，下一次启动时由 Kotlin 侧读出来展示。
#[cfg(target_os = "android")]
fn boot_log(text: &str) {
    use std::io::Write;
    let path = "/data/data/io.mijiadesktop.monitor/files/boot.log";
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = file.write_all(text.as_bytes());
        let _ = file.write_all(b"\n");
    }
}

#[cfg(target_os = "android")]
fn install_crash_hook() {
    std::panic::set_hook(Box::new(|info| {
        let location = info
            .location()
            .map(|item| format!("{}:{}:{}", item.file(), item.line(), item.column()))
            .unwrap_or_default();
        boot_log(&format!(
            "[PANIC] {info}\n位置: {location}\n{}",
            std::backtrace::Backtrace::force_capture()
        ));
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "android")]
    {
        install_crash_hook();
        boot_log("[RUST] run 进入");
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            #[cfg(target_os = "android")]
            boot_log("[RUST] setup 开始");
            if let Ok(dir) = app.path().app_data_dir() {
                #[cfg(target_os = "android")]
                {
                    crate::secret_store::install(dir);
                }
                #[cfg(not(target_os = "android"))]
                let _ = dir;
            }
            app.manage(MobileState::new().expect("初始化移动端状态失败"));
            cleanup_stale_updates(&app.handle());
            #[cfg(target_os = "android")]
            boot_log("[RUST] setup 完成");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            mobile_session,
            mobile_password_login,
            mobile_start_login,
            mobile_cancel_login,
            mobile_web_login,
            mobile_web_login_finish,
            mobile_poll_login,
            mobile_logout,
            mobile_homes,
            mobile_devices,
            mobile_panel,
            mobile_set_property,
            mobile_run_action,
            mobile_shortcuts,
            mobile_cameras,
            mobile_monitor_create,
            mobile_monitor_listen,
            mobile_monitor_quality,
            mobile_monitor_ptz,
            mobile_recordings,
            mobile_playback,
            mobile_live,
            mobile_monitor_talk,
            mobile_monitor_mic,
            mobile_set_orientation,
            mobile_check_update,
            mobile_download_update,
            mobile_install_update,
            mobile_monitor_read,
            mobile_native_mode,
            mobile_native_bounds,
            mobile_native_close,
            mobile_audio_call,
            mobile_monitor_retry,
            mobile_monitor_stop,
            mobile_monitor_log
        ])
        .run(tauri::generate_context!())
        .expect("启动失败");
}
