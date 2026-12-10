//! Independent live-view sessions with scoped local capture and quality controls.
pub mod actions;
use crate::camera::startup::{Hints, Startup, Timings};
use crate::{
    camera::{self, Event, Sessions},
    cloud::Cloud,
    error::{AppError, Result},
    models::{Device, Home},
    spec::SpecRepository,
};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering},
        Arc, Mutex,
    },
};
use std::{net::Ipv4Addr, time::Instant};
use tokio::sync::{Notify, OnceCell, OwnedSemaphorePermit, Semaphore};

const MAX_PAGE_CAMERAS: usize = 25;
/// 拉流并发上限：同一时刻最多 6 路在建立 RDT 流，其余摄像头按顺序排队，
/// 一路成功就绪后再调度下一路。这个常数可按需调整。
const MAX_ESTABLISHING_STREAMS: usize = 6;
/// Connect slots are acquired in sequence before a stream can start. Without a
/// deadline a single stalled neighbour starves every camera queued behind it,
/// which looks like a tile that spins forever until the wall is reopened.
const QUEUE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(45);

fn queue_busy() -> AppError {
    AppError::new("videoQueueTimeout", "视频连接排队超时，请重试。", true)
}

async fn acquire_slot(slots: &Arc<Semaphore>) -> Result<OwnedSemaphorePermit> {
    tokio::time::timeout(QUEUE_TIMEOUT, slots.clone().acquire_owned())
        .await
        .map_err(|_| queue_busy())?
        .map_err(|_| AppError::stale())
}

pub(crate) fn valid_page(dids: &[String]) -> bool {
    !dids.is_empty()
        && dids.len() <= MAX_PAGE_CAMERAS
        && dids.iter().collect::<std::collections::HashSet<_>>().len() == dids.len()
}

pub fn eligible(d: &Device) -> bool {
    let category = d.spec_type.as_deref().and_then(|s| s.split(':').nth(3));
    !matches!(category, Some("video-doorbell" | "doorbell"))
        && camera::profiles::doorbell(&d.model).is_none()
        && !d.model.contains(".cateye.")
        && (category == Some("camera") || d.model.contains(".camera."))
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub did: String,
    pub revision: u64,
    pub state: String,
    pub events: Vec<Event>,
    pub error: Option<AppError>,
    pub timings: Option<Timings>,
    pub qualities: Vec<camera::media_control::Quality>,
    pub features: camera::media_control::Features,
    pub diagnostics: Option<camera::queue::Diagnostics>,
}
struct Entry {
    home: Home,
    device: Device,
    revision: u64,
    state: String,
    error: Option<AppError>,
    session: Option<String>,
    stream: Arc<Sessions>,
    permit: Option<OwnedSemaphorePermit>,
    timings: Arc<Mutex<Timings>>,
    task: Option<tokio::task::AbortHandle>,
    detail: Option<actions::Lease>,
    preferred_quality: Arc<AtomicU8>,
    lowest_quality: u8,
}
struct Group {
    id: String,
    home: Home,
    generation: u64,
    alive: Arc<AtomicBool>,
    aggregate: bool,
    entries: Mutex<BTreeMap<String, Entry>>,
    cloud: Arc<Cloud>,
    specs: Arc<SpecRepository>,
    slots: Arc<Semaphore>,
    cloud_slots: Arc<Semaphore>,
    retry_slots: Arc<Semaphore>,
    initial: Arc<InitialGate>,
    hosts: BTreeMap<String, OnceCell<BTreeMap<String, Ipv4Addr>>>,
    hints: Hints,
    background: Arc<AtomicBool>,
}
#[derive(Default)]
pub struct Registry {
    active: Mutex<Option<Arc<Group>>>,
    hints: Mutex<(String, Hints)>,
    closing: Mutex<Vec<Arc<AtomicBool>>>,
    background: Arc<AtomicBool>,
}
#[derive(Default)]
struct InitialGate {
    remaining: AtomicUsize,
    changed: Notify,
    closed: AtomicBool,
}
struct InitialTurn(Option<Arc<InitialGate>>);
impl Drop for InitialTurn {
    fn drop(&mut self) {
        if let Some(g) = self.0.take() {
            g.remaining.fetch_sub(1, Ordering::AcqRel);
            g.changed.notify_waiters();
        }
    }
}
impl InitialGate {
    async fn wait(&self) {
        loop {
            let changed = self.changed.notified();
            if self.closed.load(Ordering::Acquire) || self.remaining.load(Ordering::Acquire) == 0 {
                return;
            }
            changed.await;
        }
    }
}

impl Group {
    fn current(&self, did: &str, revision: u64) -> bool {
        self.alive.load(Ordering::Acquire)
            && self
                .entries
                .lock()
                .ok()
                .and_then(|e| e.get(did).map(|e| e.revision == revision))
                .unwrap_or(false)
    }
    fn launch(self: &Arc<Self>, did: &str, initial: bool) -> Result<()> {
        if !self.alive.load(Ordering::Acquire) {
            return Err(AppError::stale());
        }
        let origin = Instant::now();
        let (device, home, revision, stream, ticket, closing, timings, preferred_quality, lowest_quality) = {
            let mut entries = self.entries.lock().map_err(|_| AppError::stale())?;
            let e = entries.get_mut(did).ok_or_else(AppError::stale)?;
            e.detail = None;
            e.revision += 1;
            if let Some(task) = e.task.take() {
                task.abort();
            }
            e.session = None;
            e.error = None;
            e.permit = None;
            e.timings = Arc::new(Mutex::new(Timings::default()));
            e.stream.stop_all_request();
            let closing = e.stream.pending_stops();
            e.state = if e.device.online {
                "connecting"
            } else {
                "offline"
            }
            .into();
            if !e.device.online {
                return Ok(());
            }
            (
                e.device.clone(),
                e.home.clone(),
                e.revision,
                e.stream.clone(),
                e.stream.begin(),
                closing,
                e.timings.clone(),
                e.preferred_quality.clone(),
                e.lowest_quality,
            )
        };
        let group = self.clone();
        let initial_turn = InitialTurn(initial.then(|| self.initial.clone()));
        let task = tokio::spawn(async move {
            let mark = |update: fn(&mut Timings, u64)| {
                if let Ok(mut t) = timings.lock() {
                    update(&mut t, origin.elapsed().as_millis() as u64);
                }
            };
            let result = async {
                let retry = if !initial {
                    tokio::time::timeout(QUEUE_TIMEOUT, group.initial.wait())
                        .await
                        .map_err(|_| queue_busy())?;
                    Some(acquire_slot(&group.retry_slots).await?)
                } else {
                    None
                };
                if !group.current(&device.did, revision) {
                    return Err(AppError::stale());
                }
                if !closing.is_empty() {
                    for _ in 0..100 {
                        if closing.iter().all(|done| done.load(Ordering::Acquire)) {
                            break;
                        }
                        if !group.current(&device.did, revision) {
                            return Err(AppError::stale());
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                    if closing.iter().any(|done| !done.load(Ordering::Acquire)) {
                        return Err(AppError::new(
                            "videoStopping",
                            "视频连接尚未完成关闭。",
                            true,
                        ));
                    }
                }
                let cloud_permit = acquire_slot(&group.cloud_slots).await?;
                mark(|t, ms| t.cloud_start_ms = Some(ms));
                if !group.current(&device.did, revision) {
                    return Err(AppError::stale());
                }
                let panel = group.specs.panel(&device).await?;
                if let Some(reason) = panel.unsupported_reason.as_ref() {
                    return Err(AppError::new("unsupported", reason, false));
                }
                if camera::power::binding(&panel).is_some() {
                    let power = camera::power::read(
                        &group.cloud,
                        &panel,
                        device.shared_read_only,
                        device.online,
                    )
                    .await?;
                    if power.awake == Some(false) {
                        return Err(AppError::new("cameraOff", "摄像机休眠中", false));
                    }
                }
                let hosts = group
                    .hosts.get(&home.id).ok_or_else(AppError::stale)?
                    .get_or_try_init(|| camera::inventory_hosts(&group.cloud, &home))
                    .await?;
                if !group.current(&device.did, revision) {
                    return Err(AppError::stale());
                }
                let mut config = camera::negotiate_with_host(
                    &group.cloud,
                    &device,
                    hosts.get(&device.did).copied(),
                )
                .await?;
                mark(|t, ms| t.cloud_ready_ms = Some(ms));
                drop(cloud_permit);
                let permit = acquire_slot(&group.slots).await?;
                drop(initial_turn);
                mark(|t, ms| t.connect_start_ms = Some(ms));
                if !group.current(&device.did, revision) {
                    return Err(AppError::stale());
                }
                let mut permits = vec![permit];
                if let Some(retry) = retry {
                    permits.push(retry);
                }
                config.monitor_startup(Startup {
                    origin,
                    timings: timings.clone(),
                    permits,
                    hints: group.hints.clone(),
                    did: device.did.clone(),
                    background: group.background.clone(),
                    preferred_quality,
                    lowest_quality,
                });
                stream.start_reserved(
                    home.id.clone(),
                    group.generation,
                    device.did.clone(),
                    config,
                    ticket,
                )
            }
            .await;
            if !group.current(&device.did, revision) {
                if let Ok(id) = result {
                    let _ = stream.stop(&home.id, group.generation, &device.did, &id);
                }
                return;
            }
            if let Ok(mut entries) = group.entries.lock() {
                if let Some(e) = entries
                    .get_mut(&device.did)
                    .filter(|e| e.revision == revision)
                {
                    match result {
                        Ok(id) => {
                            e.session = Some(id);
                            e.state = "connecting".into();
                        }
                        Err(mut error) => {
                            if matches!(
                                error.kind.as_str(),
                                "videoUnsupported"
                                    | "videoProtocolUnsupported"
                                    | "videoAuthRejected"
                                    | "permissionDenied"
                                    | "readOnly"
                            ) {
                                error.retryable = false;
                            }
                            crate::monitor_log::write(
                                "launch",
                                format!(
                                    "did={} failed kind={} retryable={} msg={}",
                                    device.did, error.kind, error.retryable, error.message
                                ),
                            );
                            e.state = if error.kind == "cameraOff" {
                                "closed"
                            } else {
                                "error"
                            }
                            .into();
                            e.error = Some(error);
                        }
                    }
                }
            }
        });
        let abort = task.abort_handle();
        if let Ok(mut entries) = self.entries.lock() {
            if let Some(e) = entries.get_mut(did).filter(|e| e.revision == revision) {
                e.task = Some(abort);
                return Ok(());
            }
        }
        task.abort();
        Ok(())
    }
    fn close(&self) -> Vec<Arc<AtomicBool>> {
        self.alive.store(false, Ordering::Release);
        self.slots.close();
        self.cloud_slots.close();
        self.retry_slots.close();
        self.initial.closed.store(true, Ordering::Release);
        self.initial.changed.notify_waiters();
        self.entries
            .lock()
            .map(|mut entries| {
                entries
                    .values_mut()
                    .flat_map(|e| {
                        e.detail = None;
                        e.revision += 1;
                        e.permit = None;
                        if let Some(task) = e.task.take() {
                            task.abort();
                        }
                        e.stream.stop_all_request();
                        e.stream.pending_stops()
                    })
                    .collect()
            })
            .unwrap_or_default()
    }
}
impl Registry {
    pub(crate) fn set_background(&self, background: bool) {
        if self.background.swap(background, Ordering::AcqRel) != background {
            // Preview suppression is invisible in the media log otherwise, and a stuck
            // `true` here is indistinguishable from cameras that stopped sending.
            crate::monitor_log::write("resources", format!("monitor background={background}"));
        }
    }
    pub fn require_member(&self,target:&actions::Target)->Result<()> {
        let group=self.group(&target.home_id,target.generation,&target.viewer_id)?;
        let entries=group.entries.lock().map_err(|_|AppError::stale())?;
        if entries.get(&target.did).is_some_and(|e|e.home.id==target.home_id&&e.revision==target.revision){Ok(())}else{Err(AppError::stale())}
    }
    /// Root context is a real household; aggregate IPC never invents a household ID.
    pub fn aggregate(&self, id:&str, generation:u64)->Result<(Arc<Cloud>,String,Vec<Device>)> {
        let active=self.active.lock().map_err(|_|AppError::stale())?;
        let g=active.as_ref().filter(|g|g.id==id&&g.generation==generation&&g.aggregate&&g.alive.load(Ordering::Acquire)).ok_or_else(AppError::stale)?;
        let devices=g.entries.lock().map_err(|_|AppError::stale())?.values().map(|e|e.device.clone()).collect();
        Ok((g.cloud.clone(),g.home.id.clone(),devices))
    }
    pub fn context(&self,home:&str,generation:u64,did:&str)->Option<(Arc<Cloud>,Home,Device,Arc<AtomicBool>)> {
        let active=self.active.lock().ok()?;
        let g=active.as_ref().filter(|g|g.aggregate&&g.generation==generation&&g.alive.load(Ordering::Acquire))?;
        let entries=g.entries.lock().ok()?;let e=entries.get(did).filter(|e|e.home.id==home)?;
        Some((g.cloud.clone(),e.home.clone(),e.device.clone(),g.alive.clone()))
    }
    pub async fn create(
        &self,
        cloud: Arc<Cloud>,
        home: Home,
        generation: u64,
        devices: Vec<Device>,
    ) -> Result<String> {
        self.create_members(cloud, devices.into_iter().map(|device|(home.clone(),device)).collect(), generation, false).await
    }
    pub async fn create_members(&self, cloud:Arc<Cloud>, members:Vec<(Home,Device)>, generation:u64, aggregate:bool)->Result<String> {
        let home=members.first().map(|(home,_)|home.clone()).ok_or_else(||AppError::invalid("请至少选择一台摄像头。"))?;
        let devices=&members;
        if devices.len() > MAX_PAGE_CAMERAS {
            // 一屏解码进程池上限是 camera_decode::MAX_WORKERS，超出会整组失败并把整面墙卡在转圈上。
            return Err(AppError::invalid(
                "一屏最多同时显示 25 路摄像头，更多请翻页查看。",
            ));
        }
        if devices.iter().any(|(_,d)| !eligible(d)) {
            return Err(AppError::invalid("请至少选择一台普通摄像头。"));
        }
        let mut entries = BTreeMap::new();
        let hosts=members.iter().map(|(home,_)|(home.id.clone(),OnceCell::new())).collect();
        for (source,device) in members {
            if entries.contains_key(&device.did) {
                return Err(AppError::invalid("摄像头重复。"));
            }
            let lowest_quality = camera::media_control::quality_value_for(&device.model, device.firmware_version.as_deref(), "sd")?;
            entries.insert(
                device.did.clone(),
                Entry {
                    home: source,
                    device,
                    revision: 0,
                    state: "connecting".into(),
                    error: None,
                    session: None,
                    stream: Arc::new(Sessions::default()),
                    permit: None,
                    timings: Arc::new(Mutex::new(Timings::default())),
                    task: None,
                    detail: None,
                    preferred_quality: Arc::new(AtomicU8::new(lowest_quality)),
                    lowest_quality,
                },
            );
        }
        let scope = format!(
            "{}:{}:{}",
            home.id,
            generation,
            Arc::as_ptr(&cloud) as usize
        );
        let hints = {
            let mut h = self.hints.lock().map_err(|_| AppError::stale())?;
            if h.0 != scope {
                h.0 = scope;
                h.1 = Arc::new(Mutex::new(BTreeMap::new()));
            }
            h.1.clone()
        };
        let online = entries.values().filter(|e| e.device.online).count();
        let group = Arc::new(Group {
            id: uuid::Uuid::new_v4().to_string(),
            home,
            generation,
            cloud,
            specs: Arc::new(SpecRepository::new()?),
            alive: Arc::new(AtomicBool::new(true)),
            aggregate,
            entries: Mutex::new(entries),
            slots: Arc::new(Semaphore::new(MAX_ESTABLISHING_STREAMS)),
            cloud_slots: Arc::new(Semaphore::new(2)),
            // Recovery streams used to run one at a time; with many cameras a
            // single slow reconnect serialised every other tile behind it.
            retry_slots: Arc::new(Semaphore::new(3)),
            initial: Arc::new(InitialGate {
                remaining: AtomicUsize::new(online),
                changed: Notify::new(),
                closed: AtomicBool::new(false),
            }),
            hosts,
            hints,
            background: self.background.clone(),
        });
        // A camera serves exactly one upstream stream, so the previous group must
        // be fully closed before the replacement asks for the same devices. The
        // old code installed the new group immediately: every automatic rebuild
        // then raced the dying workers and spun on "connecting" forever, while a
        // manual wall reopen (seconds later) succeeded because the wait happened
        // by hand.
        let retired = {
            let mut active = self.active.lock().map_err(|_| AppError::stale())?;
            active.take().map(|old| old.close())
        };
        if let Some(workers) = retired {
            if !workers.is_empty() {
                crate::monitor_log::write(
                    "group",
                    format!("create: waiting for {} retired worker(s)", workers.len()),
                );
            }
            self.await_workers(workers, std::time::Duration::from_millis(6000))
                .await;
        }
        let mut active = self.active.lock().map_err(|_| AppError::stale())?;
        if let Some(old) = active.take() {
            self.retain_closing(old.close());
        }
        *active = Some(group.clone());
        drop(active);
        crate::monitor_log::write(
            "group",
            format!(
                "create: id={} devices={} generation={} aggregate={}",
                group.id,
                group.entries.lock().map(|e| e.len()).unwrap_or(0),
                generation,
                aggregate
            ),
        );
        let dids: Vec<_> = group
            .entries
            .lock()
            .map_err(|_| AppError::stale())?
            .keys()
            .cloned()
            .collect();
        for did in dids {
            group.launch(&did, true)?;
        }
        Ok(group.id.clone())
    }
    fn group(&self, home: &str, generation: u64, id: &str) -> Result<Arc<Group>> {
        self.active
            .lock()
            .map_err(|_| AppError::stale())?
            .as_ref()
            .filter(|g| {
                g.id == id
                    && (g.home.id == home || g.aggregate && g.entries.lock().is_ok_and(|entries|entries.values().any(|e|e.home.id==home)))
                    && g.generation == generation
                    && g.alive.load(Ordering::Acquire)
            })
            .cloned()
            .ok_or_else(AppError::stale)
    }
    /// 单路摄像头操作（清晰度、云台、回放、对讲、麦克风）。
    /// 移动端沿用这个入口，与桌面详情页共用同一条会话命令通道。
    pub async fn command(
        &self,
        home: &str,
        generation: u64,
        id: &str,
        did: &str,
        operation: camera::media_control::Operation,
    ) -> Result<camera::media_control::Reply> {
        let group = self.group(home, generation, id)?;
        let (stream, session) = {
            let mut entries = group.entries.lock().map_err(|_| AppError::stale())?;
            let entry = entries.get_mut(did).ok_or_else(AppError::stale)?;
            let session = entry.session.clone().ok_or_else(AppError::stale)?;
            (entry.stream.clone(), session)
        };
        stream
            .command(home, generation, did, &session, operation, None)
            .await
    }

    pub fn read(
        &self,
        home: &str,
        generation: u64,
        id: &str,
        devices: &[Device],
    ) -> Result<Vec<Row>> {
        let group = self.group(home, generation, id)?;
        let mut reopen = vec![];
        let mut rows = vec![];
        {
            let mut entries = group.entries.lock().map_err(|_| AppError::stale())?;
            for (did, e) in entries.iter_mut() {
                let device = devices.iter().find(|d| {
                    &d.did == did
                        && d.model == e.device.model
                        && d.control_did() == e.device.control_did()
                });
                let online = device.is_some_and(|d| d.online);
                if online != e.device.online {
                    e.device.online = online;
                    if online {
                        reopen.push(did.clone());
                    } else {
                        e.detail = None;
                        e.revision += 1;
                        if let Some(task) = e.task.take() {
                            task.abort();
                        }
                        e.stream.stop_all();
                        e.session = None;
                        e.state = "offline".into();
                        e.error = None;
                    }
                }
                if let Some(device) = device {
                    e.device = device.clone();
                }
                let mut events = vec![];
                if let Some(session) = &e.session {
                    match e.stream.read(&e.home.id, generation, did, session) {
                        Ok(read) => events = read,
                        Err(error) => {
                            // The session is wedged (no frames) or gone; drop it so the retry
                            // cannot keep reading a dead worker.
                            crate::monitor_log::write(
                                "read",
                                format!(
                                    "did={} session ended kind={} retryable={} msg={}",
                                    did, error.kind, error.retryable, error.message
                                ),
                            );
                            e.session = None;
                            e.state = "error".into();
                            e.error = Some(error);
                        }
                    }
                }
                for event in &events {
                    if let Some(error) = &event.error {
                        if matches!(event.state, "operation-error" | "lens-unavailable") {
                            continue;
                        }
                        e.state = "error".into();
                        e.error = Some(error.clone());
                    } else if event.state == "stopped" {
                        e.state = "error".into();
                        e.error.get_or_insert_with(|| {
                            AppError::new("videoDisconnected", "连接已断开", true)
                        });
                    } else if event.state == "authenticated" {
                        e.state = "waiting-frame".into();
                        e.permit = None;
                    } else if event.state == "media" {
                        e.state = "live".into();
                    } else if event.state == "preview-paused" {
                        // The worker keeps reading the device but withholds frames. Reporting that
                        // as its own state stops the wall from reading it as a stalled camera and
                        // rebuilding a group that was never allowed to publish.
                        e.state = "preview-paused".into();
                        e.error = None;
                    }
                }
                if matches!(e.state.as_str(), "live" | "error" | "offline" | "closed") {
                    e.permit = None;
                }
                if e.error.as_ref().is_some_and(|e| e.kind == "authExpired") {
                    return Err(AppError::auth());
                }
                // The media controller emits audio only after explicit Listen.
                // The monitor group remains the sole event reader in both views.
                rows.push(Row {
                    did: did.clone(),
                    revision: e.revision,
                    state: e.state.clone(),
                    error: e.error.clone(),
                    events,
                    timings: e.timings.lock().ok().map(|t| t.clone()),
                    diagnostics: e
                        .session
                        .as_ref()
                        .and_then(|id| e.stream.diagnostics(&e.home.id, generation, did, id)),
                    qualities: camera::media_control::device_features(&e.device).qualities,
                    features: camera::media_control::device_features(&e.device),
                });
            }
        }
        for did in reopen {
            group.launch(&did, false)?;
        }
        Ok(rows)
    }
    pub fn power_changed(&self, home: &str, generation: u64, did: &str, awake: bool) -> Result<()> {
        let group = self
            .active
            .lock()
            .map_err(|_| AppError::stale())?
            .as_ref()
            .filter(|g| {
                (g.home.id == home || g.aggregate && g.entries.lock().is_ok_and(|entries|entries.get(did).is_some_and(|e|e.home.id==home))) && g.generation == generation && g.alive.load(Ordering::Acquire)
            })
            .cloned();
        let Some(group) = group else {
            return Ok(());
        };
        {
            let mut entries = group.entries.lock().map_err(|_| AppError::stale())?;
            let Some(e) = entries.get_mut(did) else {
                return Ok(());
            };
            if awake && matches!(e.state.as_str(), "live" | "connecting" | "waiting-frame") {
                return Ok(());
            }
            if !awake {
                e.detail = None;
                e.revision += 1;
                if let Some(task) = e.task.take() {
                    task.abort();
                }
                e.stream.stop_all_request();
                e.session = None;
                e.permit = None;
                e.state = "closed".into();
                e.error = Some(AppError::new("cameraOff", "摄像机休眠中", false));
                return Ok(());
            }
        }
        group.launch(did, false)
    }
    pub fn retry(
        &self,
        home: &str,
        generation: u64,
        id: &str,
        did: &str,
        device: &Device,
    ) -> Result<()> {
        let group = self.group(home, generation, id)?;
        {
            let mut entries = group.entries.lock().map_err(|_| AppError::stale())?;
            let e = entries.get_mut(did).ok_or_else(AppError::stale)?;
            if e.device.model != device.model || e.device.control_did() != device.control_did() {
                return Err(AppError::stale());
            }
            e.device = device.clone();
        }
        group.launch(did, false)
    }
    pub fn stop(&self, home: &str, generation: u64, id: &str) -> Vec<Arc<AtomicBool>> {
        let Ok(mut active) = self.active.lock() else {
            return vec![];
        };
        if active
            .as_ref()
            .is_some_and(|g| g.id == id && g.home.id == home && g.generation == generation)
        {
            crate::monitor_log::write(
                "group",
                format!("stop: id={} generation={}", id, generation),
            );
            self.retain_closing(active.take().unwrap().close())
        } else {
            vec![]
        }
    }
    pub fn clear_hints(&self) {
        if let Ok(mut hints) = self.hints.lock() {
            hints.0.clear();
            hints.1 = Arc::new(Mutex::new(BTreeMap::new()));
        }
    }
    /// Blocks the next create until every retired worker has reported completion.
    /// Returning early would let two streams for the same camera overlap, which the
    /// device answers by simply not sending frames.
    async fn await_workers(&self, workers: Vec<Arc<AtomicBool>>, limit: std::time::Duration) {
        if workers.is_empty() {
            return;
        }
        let deadline = std::time::Instant::now() + limit;
        while !workers.iter().all(|done| done.load(Ordering::Acquire)) {
            if std::time::Instant::now() >= deadline {
                crate::monitor_log::write("group", "retired workers outlived the wait window");
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        self.retain_closing(workers);
    }
    fn retain_closing(&self, workers: Vec<Arc<AtomicBool>>) -> Vec<Arc<AtomicBool>> {
        self.closing
            .lock()
            .map(|mut pending| {
                pending.retain(|d| !d.load(Ordering::Acquire));
                for done in workers {
                    if !done.load(Ordering::Acquire)
                        && !pending.iter().any(|d| Arc::ptr_eq(d, &done))
                    {
                        pending.push(done);
                    }
                }
                pending.clone()
            })
            .unwrap_or_default()
    }
    pub fn stop_all(&self) -> Vec<Arc<AtomicBool>> {
        let workers = self
            .active
            .lock()
            .ok()
            .and_then(|mut g| g.take())
            .map(|g| g.close())
            .unwrap_or_default();
        self.retain_closing(workers)
    }
}
impl Drop for Registry {
    fn drop(&mut self) {
        self.stop_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use camera::queue::Sender;
    use serde_json::json;
    #[test]
    fn aggregate_routes_each_household_and_revokes_transient_camera_contexts_on_close() {
        let (r,mut g,mut senders,mut stops)=group();r.active.lock().unwrap().take();
        let group=Arc::get_mut(&mut g).unwrap();group.aggregate=true;
        {let mut entries=group.entries.lock().unwrap();let e=entries.get_mut("b").unwrap();e.home.id="other".into();e.device.shared_read_only=true;let (stream,tx,stop)=Sessions::fixture("other",1,"b","b");e.stream=Arc::new(stream);senders[1]=tx;stops[1]=stop;}
        *r.active.lock().unwrap()=Some(g.clone());
        senders[0].try_send(media()).unwrap();senders[1].try_send(media()).unwrap();
        let rows=r.read("h",1,"opaque",&[device("a"),{let mut d=device("b");d.shared_read_only=true;d}]).unwrap();assert_eq!(rows.iter().filter(|r|r.state=="live").count(),2);
        let (_,home,source,alive)=r.context("other",1,"b").unwrap();assert_eq!(home.id,"other");assert!(source.shared_read_only);assert!(r.context("h",1,"b").is_none());
        let target=actions::Target{home_id:"other".into(),generation:1,viewer_id:"opaque".into(),did:"b".into(),revision:1};r.require_member(&target).unwrap();assert!(r.require_member(&actions::Target{home_id:"h".into(),..target.clone()}).is_err());
        r.stop("h",1,"opaque");assert!(!alive.load(Ordering::Acquire));assert!(r.context("other",1,"b").is_none());assert!(stops.iter().all(|stop|stop.load(Ordering::Acquire)));
    }
    fn device(did: &str) -> Device {
        serde_json::from_value(json!({"did":did,"name":"same","model":"fixture.camera.v1","online":true,"roomId":"r","roomName":"r"})).unwrap()
    }
    type Fixture = (Registry, Arc<Group>, Vec<Sender>, Vec<Arc<AtomicBool>>);
    pub(super) fn group() -> Fixture {
        let credentials=serde_json::from_value(json!({"user_id":"1","security":"YQ==","service_token":"inert","region":"cn","device_id":"inert","service_id":"xiaomiio","c_user_id":"inert"})).unwrap();
        let mut entries = BTreeMap::new();
        let mut senders = vec![];
        let mut stops = vec![];
        let slots = Arc::new(Semaphore::new(2));
        for did in ["a", "b"] {
            let (stream, tx, stop) = Sessions::fixture("h", 1, did, did);
            senders.push(tx);
            stops.push(stop);
            entries.insert(
                did.into(),
                Entry {
                    home: serde_json::from_value(serde_json::json!({"id":"h","name":"test","ownerId":"1","rooms":[],"shared":false})).unwrap(),
                    device: device(did),
                    revision: 1,
                    state: "waiting-frame".into(),
                    error: None,
                    session: Some(did.into()),
                    stream: Arc::new(stream),
                    permit: Some(slots.clone().try_acquire_owned().unwrap()),
                    timings: Arc::new(Mutex::new(Timings::default())),
                    task: None,
                    detail: None,
                    preferred_quality: Arc::new(AtomicU8::new(1)),
                    lowest_quality: 1,
                },
            );
        }
        let r = Registry::default();
        let g = Arc::new(Group {
            id: "opaque".into(),
            home: serde_json::from_value(
                json!({"id":"h","name":"h","ownerId":"1","shared":false,"rooms":[]}),
            )
            .unwrap(),
            generation: 1,
            alive: Arc::new(AtomicBool::new(true)),
            aggregate: false,
            entries: Mutex::new(entries),
            cloud: Arc::new(Cloud::new(credentials).unwrap()),
            specs: Arc::new(SpecRepository::new().unwrap()),
            slots,
            cloud_slots: Arc::new(Semaphore::new(2)),
            retry_slots: Arc::new(Semaphore::new(1)),
            initial: Arc::new(InitialGate::default()),
            hosts: [("h".into(),OnceCell::new())].into(),
            hints: Arc::new(Mutex::new(BTreeMap::new())),
            background: r.background.clone(),
        });
        *r.active.lock().unwrap() = Some(g.clone());
        (r, g, senders, stops)
    }
    fn media() -> Event {
        Event {
            data: Some("AA==".into()),
            codec: Some("h264"),
            ..Event::state("media")
        }
    }
    #[test]
    fn controls_bind_to_exact_group_home_device_and_route_revision() {
        let (r, g, _, _) = group();
        let t = actions::Target {
            home_id: "h".into(),
            generation: 1,
            viewer_id: "opaque".into(),
            did: "a".into(),
            revision: 1,
        };
        let (stream, id) = r.route(&t).unwrap();
        assert_eq!(id, "a");
        assert!(Arc::ptr_eq(&stream, &g.entries.lock().unwrap()["a"].stream));
        for wrong in [
            actions::Target {
                home_id: "other".into(),
                ..t.clone()
            },
            actions::Target {
                generation: 2,
                ..t.clone()
            },
            actions::Target {
                viewer_id: "old".into(),
                ..t.clone()
            },
            actions::Target {
                did: "missing".into(),
                ..t.clone()
            },
            actions::Target {
                revision: 0,
                ..t.clone()
            },
        ] {
            assert!(r.route(&wrong).is_err());
        }
        g.entries.lock().unwrap().get_mut("a").unwrap().revision = 2;
        assert!(r.route(&t).is_err());
        r.stop_all();
        assert!(r.route(&actions::Target { revision: 2, ..t }).is_err());
    }
    #[test]
    fn local_recording_errors_and_saved_files_do_not_disconnect_a_route() {
        let (r, _, tx, stops) = group();
        let mut failed = media();
        failed.state = "operation-error";
        failed.data = None;
        failed.error = Some(AppError::new(
            "recordingLimit",
            "录像已达到时长限制。",
            false,
        ));
        tx[0].try_send(failed).unwrap();
        let mut saved = media();
        saved.state = "saved";
        saved.data = None;
        saved.file = Some(camera::saved_media::SavedMedia {
            id: "opaque-export".into(),
            file_name: "clip.mp4".into(),
            kind: "recording",
        });
        tx[0].try_send(saved).unwrap();
        tx[1].try_send(media()).unwrap();
        let rows = r
            .read("h", 1, "opaque", &[device("a"), device("b")])
            .unwrap();
        assert_ne!(rows[0].state, "error");
        assert!(rows[0].error.is_none());
        assert_eq!(rows[0].events.len(), 2);
        assert!(rows[0].events[1].file.is_some());
        assert_eq!(rows[1].state, "live");
        assert!(stops.iter().all(|s| !s.load(Ordering::Acquire)));
    }
    #[test]
    fn repeated_stop_retains_workers_that_are_still_closing() {
        let (r, g, _, _) = group();
        let done = g.entries.lock().unwrap()["a"].stream.hold_fixture_worker();
        assert!(r
            .stop("h", 1, "opaque")
            .iter()
            .any(|d| Arc::ptr_eq(d, &done)));
        assert!(r.stop_all().iter().any(|d| Arc::ptr_eq(d, &done)));
        done.store(true, Ordering::Release);
        assert!(r.stop_all().is_empty());
    }
    #[test]
    fn closing_during_retry_preparation_keeps_the_previous_worker_barrier() {
        let (r, g, _, _) = group();
        let stream = g.entries.lock().unwrap()["a"].stream.clone();
        let done = stream.hold_fixture_worker();
        stream.stop_all_request();
        assert!(stream.stop_all_request().is_none());
        assert!(r.stop_all().iter().any(|d| Arc::ptr_eq(d, &done)));
        done.store(true, Ordering::Release);
        assert!(r.stop_all().is_empty());
    }
    #[test]
    fn distinct_receivers_do_not_consume_or_stop_each_other() {
        let (r, g, tx, stops) = group();
        for t in &tx {
            t.try_send(media()).unwrap();
        }
        assert_eq!(g.slots.available_permits(), 0);
        let rows = r
            .read("h", 1, "opaque", &[device("a"), device("b")])
            .unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows
            .iter()
            .all(|r| r.events.len() == 1 && r.state == "live"));
        assert_eq!(g.slots.available_permits(), 2);
        assert!(stops.iter().all(|s| !s.load(Ordering::Acquire)));
    }
    #[test]
    fn authenticated_route_releases_capacity_without_waiting_for_video() {
        let (r, g, tx, _) = group();
        let mut e = media();
        e.state = "authenticated";
        e.data = None;
        tx[0].try_send(e).unwrap();
        let rows = r
            .read("h", 1, "opaque", &[device("a"), device("b")])
            .unwrap();
        assert_eq!(rows[0].state, "waiting-frame");
        assert_eq!(g.slots.available_permits(), 1);
        assert!(rows[0].events.iter().all(|e| e.state != "media"));
    }
    #[tokio::test]
    async fn retries_wait_for_every_initial_turn_and_failed_preparations_release_turns() {
        let gate = Arc::new(InitialGate {
            remaining: AtomicUsize::new(2),
            ..Default::default()
        });
        let first = InitialTurn(Some(gate.clone()));
        let second = InitialTurn(Some(gate.clone()));
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(10), gate.wait())
                .await
                .is_err()
        );
        drop(first);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(10), gate.wait())
                .await
                .is_err()
        );
        drop(second);
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(1), gate.wait())
                .await
                .is_ok()
        );
    }
    #[tokio::test]
    async fn closing_group_wakes_retry_waiters_even_during_cloud_preparation() {
        let (r, g, _, _) = group();
        g.initial.remaining.store(1, Ordering::Release);
        r.stop_all();
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(1), g.initial.wait())
                .await
                .is_ok()
        );
        assert!(g.cloud_slots.is_closed() && g.retry_slots.is_closed());
    }
    #[tokio::test]
    async fn closing_aborts_cloud_preparation_instead_of_leaving_requests_running() {
        let (r, g, _, _) = group();
        let task = tokio::spawn(std::future::pending::<()>());
        g.entries.lock().unwrap().get_mut("a").unwrap().task = Some(task.abort_handle());
        r.stop_all();
        assert!(task.await.unwrap_err().is_cancelled());
    }
    #[test]
    fn wrong_group_context_and_late_stop_cannot_close_current_owner() {
        let (r, _, _, stops) = group();
        assert!(r.read("other", 1, "opaque", &[]).is_err());
        assert!(r.read("h", 2, "opaque", &[]).is_err());
        assert!(r.stop("h", 1, "old").is_empty());
        assert!(stops.iter().all(|s| !s.load(Ordering::Acquire)));
        r.stop("h", 1, "opaque");
        assert!(stops.iter().all(|s| s.load(Ordering::Acquire)));
    }
    #[test]
    fn one_offline_or_failed_camera_leaves_healthy_stream_running() {
        let (r, _, tx, stops) = group();
        tx[1].try_send(media()).unwrap();
        let mut offline = device("a");
        offline.online = false;
        let rows = r.read("h", 1, "opaque", &[offline, device("b")]).unwrap();
        assert_eq!(rows[0].state, "offline");
        assert_eq!(rows[1].state, "live");
        assert!(stops[0].load(Ordering::Acquire));
        assert!(!stops[1].load(Ordering::Acquire));
    }
    #[test]
    fn closing_invalidates_pending_versions_releases_capacity_and_stops_all_routes() {
        let (r, g, _, stops) = group();
        assert!(g.current("a", 1));
        r.stop_all();
        assert!(!g.current("a", 1));
        assert!(g.slots.is_closed());
        assert!(stops.iter().all(|s| s.load(Ordering::Acquire)));
        assert!(r.read("h", 1, "opaque", &[]).is_err());
    }
    #[test]
    fn registry_forwards_requested_audio_to_the_single_event_reader() {
        let (r, _, tx, _) = group();
        let mut e = media();
        e.state = "audio";
        tx[0].try_send(e).unwrap();
        assert_eq!(
            r.read("h", 1, "opaque", &[device("a"), device("b")])
                .unwrap()[0]
                .events[0]
                .state,
            "audio"
        );
    }
    #[test]
    fn a_closed_receiver_cannot_turn_a_permission_failure_into_a_retryable_disconnect() {
        let (r, _, tx, _) = group();
        let mut failure = media();
        failure.state = "error";
        failure.error = Some(AppError::new("videoAuthRejected", "rejected", false));
        tx[0].try_send(failure).unwrap();
        drop(tx);
        for _ in 0..3 {
            let rows = r
                .read("h", 1, "opaque", &[device("a"), device("b")])
                .unwrap();
            let error = rows[0].error.as_ref().unwrap();
            assert_eq!(error.kind, "videoAuthRejected");
            assert!(!error.retryable);
        }
    }
    #[test]
    fn basic_eligibility_excludes_doorbells_even_if_their_model_contains_camera() {
        let mut d = device("a");
        assert!(eligible(&d));
        d.spec_type = Some("urn:miot-spec-v2:device:doorbell:0000:fixture:1".into());
        assert!(!eligible(&d));
        d.spec_type = None;
        d.model = "madv.cateye.mi3iot".into();
        assert!(!eligible(&d));
    }
}
