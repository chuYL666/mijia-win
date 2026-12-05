# 米家Desktop 云电脑开发环境

这些脚本随仓库一起分发，云电脑上 clone 完就能用。代码本身在 GitHub（`chuYL666/mijia-win`，2759 个文件，含 5 个 FFmpeg 解码器 dll）。

## 三步

```
1-check-env.ps1     先跑这个，看缺什么（只读，不改系统）
2-install-env.ps1   装 Node / Git / MSYS2 / Rust（需要管理员）
3-build.ps1         拉代码、装依赖、编译出 exe
```

云电脑上：

```
git clone https://github.com/chuYL666/mijia-win.git
cd mijia-win
```

然后在 PowerShell 里跑 `.\docs\cloud-setup\1-check-env.ps1`。也可以右键脚本「使用 PowerShell 运行」。

## 环境要求

| 组件 | 版本 | 说明 |
|---|---|---|
| Windows | 10 1809+ / 11 | 需要 WebView2（Win11 自带，Win10 一般也有） |
| Node.js | 22 或 26 | 仓库 `.node-version` 写的是 26.12.1，本机实测 22.22.2 也能编 |
| Rust | 1.98.1，**x86_64-pc-windows-gnu** | 仓库根有 `rust-toolchain.toml`，但 target 要显式指定 |
| MSYS2 | 最新 | 提供 `gcc` / `windres`，gnu 工具链必需 |
| 磁盘 | ≥ 30 GB | `src-tauri/target` 全量约 3.2 GB，`node_modules` 约 1 GB |

## 三个必须知道的坑

**1. PATH 顺序：MSYS2 必须在 Rust 之前**

MSYS2 的 `gcc.exe` 会加载 PATH 里先找到的 `libgcc_s_seh-1.dll`。Rust 的 gnu 工具链目录里也有一份，加载错了 `gcc` 会**静默退出、退出码 1、没有任何报错**，表现为 `ring` 的 `Compiler family detection failed`，然后一路崩。`3-build.ps1` 已经把顺序写死了。

**2. 不要用 `cargo.exe` 代理**

如果 `~/.rustup` 里没有 `toolchains` 目录，`~/.cargo/bin/cargo.exe` 只是个代理，一调用就卡在联网「同步工具链」上，表现为编译长时间无输出。脚本会优先用工具链真实路径。

**3. 编译期间别让别的程序抢 target 目录**

同一台机器上有别的进程在跑这个项目的 Android 构建时，会锁住 `target`，报 `failed to remove *.rcgu.o: 拒绝访问`。编译前确认没有并发的 `cargo`。

## 编译命令（脚本里的原样）

```powershell
$env:PATH = "C:\msys64\mingw64\bin;$env:USERPROFILE\.rustup\toolchains\1.98.1-x86_64-pc-windows-gnu\bin;$env:PATH"
npm ci
npm run build
npx tauri build --no-bundle --target x86_64-pc-windows-gnu --config '{"build":{"beforeBuildCommand":""}}'
```

产物：`src-tauri\target\x86_64-pc-windows-gnu\release\mijia-desktop.exe`

打包便携版（在 Git Bash 里跑，不要用 `Compress-Archive`，中文文件名会乱码）：

```bash
bash scripts/pack-portable.sh
```

## 日常开发

```
npm run build      前端产物（tsc + vite）到 dist/
npm test           vitest，88 个文件约 1200 例
npm run tauri dev  热重载调试
```

改完代码推送到 GitHub 就行，云电脑上有正常 git，不需要本机那套 REST 推送脚本。

## 发布流水线

本机原来的发布流程（打包 → 资料库 → GitHub Release → 下载站）依赖几个只在本机的脚本，云电脑上需要重新配：

- 资料库上传：`skill-library` 里的 `drive/upload_drive_file.py`，节点 id `4B4a1N2HfskAcwHsyX47Yw`
- GitHub Release：需要 token，且附件名必须是 `mijia-desktop-<版本>-portable.zip`
- 下载站：`fcbox-download-site` 仓库，`python scripts/sync_gh.py` → `stamp.py` → push → 部署

版本号要同步改四处：`package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`、`scripts/update-portable.cmd`（`npm run version:set -- <版本>` 能代劳前三处）。

## 访问不了 GitHub 的话

用离线源码快照 `mijia-win-source.zip`（含全部源码和解码器 dll），解压后把 `docs/cloud-setup/` 里的脚本拷过去跑。`3-build.ps1` 检测到目录已有 `package.json` 就不会再 clone。

npm 和 crates 依赖还是要联网，国内建议先设镜像：

```powershell
npm config set registry https://registry.npmmirror.com
```

`~/.cargo/config.toml` 里加：

```toml
[source.crates-io]
replace-with = "ustc"

[source.ustc]
registry = "sparse+https://mirrors.ustc.edu.cn/crates.io-index/"
```
