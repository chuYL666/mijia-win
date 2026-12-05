<h1 align="center">米家 Desktop</h1>

<p align="center">在 Windows 上控制米家设备、固定桌面卡片、查看多路监控。</p>

<p align="center">
  <a href="https://github.com/chuYL666/mijia-win/releases/latest"><img alt="最新版本" src="https://img.shields.io/github/v/release/chuYL666/mijia-win?style=for-the-badge&amp;label=release&amp;color=2563eb"></a>
  <a href="https://github.com/chuYL666/mijia-win/releases"><img alt="累计下载量" src="https://img.shields.io/github/downloads/chuYL666/mijia-win/total?style=for-the-badge&amp;label=downloads&amp;color=0e7490"></a>
</p>

<p align="center">
  <a href="https://github.com/chuYL666/mijia-win/releases/latest"><strong>下载 Windows 版</strong></a> ·
  <a href="https://chuyl666.github.io/mijia-win/">官网</a> ·
  <a href="docs/MCP.md">MCP 指南</a> ·
  <a href="https://github.com/chuYL666/mijia-win/issues">反馈</a>
</p>

> [!NOTE]
> 正式版支持 **Windows 10 / 11（x64）**，运行需要 Microsoft Edge WebView2 Runtime。

![米家 Desktop 首页，上方切换家庭与房间，下方查看和控制设备卡片](docs/screenshots/home.webp)

## 核心功能

- **设备管理**可按家庭和房间查看设备、读数和详情，也可直接通过卡片控制设备。卡片可以拖动排序；支持额外快捷项或读数的型号可设为大卡片。
- **桌面卡片**可按显示器独立启用，分别设置栅格、留白和布局。[桌面卡片指南](docs/DESKTOP_WIDGETS.md)
- **多路监控**在独立窗口中查看当前家庭或多个家庭的摄像机，看画面时仍可继续操作其他设备。支持的型号还可回看、对讲、截图和录像。[视频播放与兼容性](docs/VIDEO_PLAYBACK.md)
- **智能家居 MCP**可让兼容的 AI 助手控制设备、查询读数或启动场景。设备匹配和操作由米家云端处理。[MCP 接入说明](docs/MCP.md)

### 多路摄像机监控

![米家 Desktop 监控窗口，四路摄像机画面按两行两列排列](docs/screenshots/monitor.webp)

截图使用模拟设备与合成监控画面。

## 下载与使用

发布页提供 Windows x64 便携版。[最新 Release](https://github.com/chuYL666/mijia-win/releases/latest)

- **便携版**（`.zip`）完整解压，再运行目录中的 `mijia-desktop.exe`；也可双击包内「更新米家Desktop.cmd」一键更新。

用手机上的米家 App 扫码确认登录，再选择家庭。设备功能取决于型号、固件和账号权限。[平台支持与数据说明](docs/PLATFORMS.md) · [应用内更新](docs/APP_UPDATES.md)

[设备适配与控件](docs/DEVICE_COVERAGE.md)

## 从源码运行

[![构建状态](https://github.com/chuYL666/mijia-win/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/chuYL666/mijia-win/actions/workflows/ci.yml)

客户端基于 Tauri 2、Rust 和 TypeScript。安装 Git、Node.js、Rust 及 [Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)后，运行以下命令启动开发客户端。

```bash
git clone https://github.com/chuYL666/mijia-win.git
cd mijia-win
npm ci
npm run tauri -- dev
```

Windows 上要编出可用的便携版（x86_64-pc-windows-gnu + MSYS2），环境有两个容易踩的坑：MSYS2 的 `bin` 必须排在 Rust 工具链目录**之前**，否则 `gcc` 会加载错的 `libgcc_s_seh-1.dll` 静默退出；`~/.rustup` 缺少 `toolchains` 时 `cargo.exe` 只是会联网同步的代理，会卡住不动。仓库里的 [`docs/cloud-setup`](docs/cloud-setup/README.md) 提供三个脚本，自动检查环境、安装依赖并编译：

```powershell
powershell -ExecutionPolicy Bypass -File .\docs\cloud-setup\1-check-env.ps1
```

## 反馈与许可

查看 [更新日志](CHANGELOG.md)，或在 [GitHub Issues](https://github.com/chuYL666/mijia-win/issues) 提交版本号、系统版本和脱敏后的复现步骤。

米家 Desktop 是独立第三方客户端，与小米或米家无隶属关系。原创代码采用 [MIT 许可](LICENSE)。第三方素材、字体及依赖遵循各自许可，详见 [第三方声明](docs/THIRD_PARTY_NOTICES.md)。
