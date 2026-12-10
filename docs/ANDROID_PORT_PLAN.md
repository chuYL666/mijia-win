# 安卓端移植计划（桌面 1.3.15 → Android）

## 一、现状：不是从零开始，已经有一个可用的安卓骨架

仓库外的安卓工程（历史产物，未进 git）已经跑通了一条完整链路：

| 项目 | 现状 |
| --- | --- |
| 工程位置 | `src-tauri/gen/android`（Tauri v2 生成）+ 仓库内的 `mobile/`（前端）、`src-tauri/src/mobile.rs`（安卓专用 Rust 入口） |
| 应用版本 | 0.4.28（`tauri.properties` 里独立版本号，与桌面 1.3.15 不同步） |
| 产物 | `app-arm64-release.apk`，13 MB，已用 `keystore/mijia.jks` 签名 |
| 已实现能力 | 扫码/密码登录、家庭列表、摄像头清单、**3×3 九路实时预览**、画质切换、云台、录像回放、双向对讲、横竖屏切换、应用内更新（下载 APK + 静默安装） |
| 视频链路 | Rust 侧把摄像头流打成 MPEG-TS 分片 → 前端 `mpegts.js` 走 MSE 播放；WebView 不支持 HEVC 时降级到原生 ExoPlayer 图层（`native_*` 命令） |
| 桌面命令数 | 173 个（`lib.rs` 注册约 120 个），安卓侧只暴露 31 个 |

结论：**监控这条主线已经在安卓上跑通了**，缺的是"全屋设备控制"那一大块。

## 二、差距清单

### A. 摄像头 / 监控（基础已有，需对齐细节）
- 分屏档位：桌面 4/9/16/25/36，安卓固定 9（本次决定：手机端就是 9 路，不追 25）。
- 分批队列拉流（并发 6、空位跳过、单路超时）：安卓侧 `mobile.rs` 尚未接入 `monitor.rs` 的新常数，需要核对是否已是 6 并发。
- 缺：多页翻页（桌面单页 25、可翻页）、画面填充方式设置、看护（miss care）、门铃云回放、摄像头诊断。

### B. 看板（完全缺失）
桌面"在线设备 / 灯光 / 空调 / 插座 / 监控"五张卡 + 在线/离线勾选筛选，安卓端没有对应界面与命令。

### C. 全屋设备控制（完全缺失，工作量最大）
桌面已支持：灯（模式/收藏/设置）、插座（含电量统计）、空调、窗帘、浴霸、晾衣机、冰箱、洗碗机、净水器/饮水机、电饭煲、空气炸锅、吊扇灯、音箱、扫地机、吸尘器、门铃、路由器、各类传感器、家庭场景、家庭卡片编辑。
安卓端这些命令一个都没注册（`lib.rs` 的 120 个命令只在 `feature = "desktop"` 下编译）。

### D. 桌面专属、安卓上不需要（明确排除）
托盘图标、桌面壁纸、窗口置顶/多窗口、Windows 媒体解码（Media Foundation）、`single-instance`、`autostart`、桌面小控件。
MCP 服务端（axum + rmcp）理论上能在安卓跑本地端口，但手机场景价值低，放到最后一期。

## 三、技术路线：复用桌面代码，而不是再造一套

两个可选做法：

1. **继续在 `mobile/main.ts` 上手写页面**——每个设备类型都要重写一遍 UI 和交互，等于把桌面 380 个前端文件重做一次，长期还会有两套逻辑漂移。
2. **让桌面那套 `src/` 前端直接跑在安卓 WebView 里**，Rust 端把 120 个命令在安卓下也编出来，仅对平台相关模块做 `cfg` 隔离——功能天然对齐，代价是 UI 要做手机适配与平台层隔离。

计划采用 **方案 2 为主、方案 1 的成果作为兜底**：监控墙继续用已经跑通的 MSE/ExoPlayer 链路，其余页面复用桌面 UI。

需要处理的平台隔离点：

| 模块 | 桌面实现 | 安卓处理 |
| --- | --- | --- |
| `camera_decode` / `monitor` | Windows 原生解码 + 帧回传 | 保留 `mobile.rs` 的 MPEG-TS + ExoPlayer 通道，监控 UI 走这层 |
| `keyring` 凭据存储 | Windows 凭据管理器 | 改 Android Keystore 或应用私有目录加密存储 |
| `app_update` | Tauri updater + minisign | 已有 `mobile_check_update` / `install_android_apk`，保留 |
| `desktop_idle` / `wallpaper` / `tray` | 仅 Windows | `cfg(target_os = "windows")` 硬隔离，不进安卓包 |
| 插件注册 | dialog / autostart / single-instance / updater / wallpaper | 安卓只注册 dialog |

## 四、分期与验收

### 第 0 期：安卓构建基线（1 轮）
- 把 `mobile/`、`mobile.rs`、`gen/android` 纳入 git（`gen/` 目前被 `.gitignore` 排除，改成只忽略 `gen/android/build` 之类产物）。
- `lib.rs` 增加 `#[cfg(mobile)] mod mobile;` 与 `crate-type = ["rlib", "cdylib"]`，让安卓能真正调起 Rust 层。
- 云主机上用 `cloud-env.sh`（JDK17 + SDK + NDK27 + gradle 9.6.1）跑通一次 `assembleArm64Release`。
- 验收：产出可安装的 arm64 APK，版本号与桌面统一为 1.3.15。

### 第 1 期：看板（1–2 轮）
- 新增移动版看板页：五张卡 + 在线/离线筛选（与桌面 1.3.15 的筛选逻辑共用一份数据判断）。
- 验收：手机上能看到各卡数量、点开"在线设备"能筛在线/离线。

### 第 2 期：常用设备控制（2–3 轮）
- 灯、插座、空调、窗帘四类的开关/亮度/温度/位置控制，命令下沉到跨平台层。
- 验收：手机上能真正开关灯、调亮度、调空调温度。

### 第 3 期：其余设备类型（多轮）
- 浴霸、晾衣机、净水器、冰箱、洗碗机、电饭煲、炸锅、吊扇灯、扫地机、音箱、门铃、路由器、传感器、场景与卡片编辑，按设备类型逐个接入。
- 验收：每类设备有对应的手机页面，且读写与桌面一致。

### 第 4 期：监控补齐 + 收尾（多轮）
- 看护、门铃云回放、翻页、诊断；MCP 服务端（可选）。
- 验收：功能清单与桌面 1.3.15 逐条对齐，形成对照表。

## 五、风险

- **解码层是最大不确定项**：桌面 25 路靠 Windows 硬解，安卓靠 WebView MSE + ExoPlayer，9 路是实测可行的上限，往上调要看机型。
- **两套前端并存期间的逻辑漂移**：第 1–3 期必须把业务判断（如在线/离线判定、能力矩阵）放在共享模块里，不能各自实现。
- **`gen/android` 入库**：Gradle 产物体积大，只提交源码与配置。
- **发布渠道**：安卓包走 `fcbox-apk-center` 下载站，签名沿用 `keystore/mijia.jks`，更换签名会导致老版本无法覆盖安装。

## 六、当前进度

- [x] 安卓工具链在云主机就绪（JDK 17、Android SDK、NDK 27.2、Gradle 9.6.1）
- [x] `aarch64-linux-android` Rust 目标已安装
- [x] 便携核心（不含 desktop feature）编译到安卓通过：第一次只报 1 处错误，`platform_paths.rs` 的"用文件管理器打开目录"没有覆盖移动平台，补上非桌面分支后 `cargo check --lib --target aarch64-linux-android --no-default-features` 通过（64 条 warning，0 error）
- [x] Linux 主机上 `--no-default-features` 复核通过，改动没有破坏原有平台分支
- [ ] 桌面（Windows）构建复核——本机缺 GTK/Windows SDK 无法验证，需在 Windows 或 CI 上跑一次
- [x] mobile 模块入库、`lib.rs` 接上安卓入口、`crate-type` 加 `cdylib`
- [x] 云主机跑通 `assembleArm64Release`，产出 `米家Android_1.3.15_arm64.apk`（13 MB，V2 签名 `CN=Mijia Monitor`）
- [x] 补齐移动端依赖的 4 处接口：`Registry::command`、`camera::rdt` 可见性、`secret_store` 声明、网页登录换会话
- [x] 发现并绕过两个坑：手机端前端资源必须放进 APK 的 `assets/`（不会编进 .so）；2 核 3G 机器上 release 的 LTO 会把编译拖死，安卓改用 `LTO=false / codegen-units=16`
- [x] 第 1 期：看板五卡 + 在线/离线筛选（1.3.16，共享分类模块 `src/device-categories.ts`）
- [x] 启动三轮修复：JNI identifier 不匹配（`io.mijiadesktop.client` → `io.mijiadesktop.monitor`）、devUrl 误判调试模式（mobile feature 补 `tauri/custom-protocol`）、登录态不落盘（安卓走 `secret_store` 私有目录）
- [ ] 第 2 期：常用设备控制——Rust 新增 `mobile_panel / mobile_set_property / mobile_run_action`，复用 `SpecRepository` 与云面板读写；移动端详情面板渲染开关/滑杆/枚举/动作按钮（1.3.17，待真机验收）

