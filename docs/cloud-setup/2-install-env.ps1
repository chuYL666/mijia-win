<#
  2-install-env.ps1 — 安装 Node / Git / MSYS2 / Rust。
  需要管理员权限：右键 → 使用 PowerShell 运行，或从管理员 PowerShell 里执行。
#>

$ErrorActionPreference = 'Continue'
# 进度条会把输出冲成乱码，关掉
$ProgressPreference = 'SilentlyContinue'

function Step($text) { Write-Host "`n>>> $text" -ForegroundColor Cyan }
function Good($text) { Write-Host "    [OK] $text" -ForegroundColor Green }
function Warn($text) { Write-Host "    [!!] $text" -ForegroundColor Yellow }

# --- 管理员检查 ---
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "`n需要管理员权限。请右键这个脚本 → 使用 PowerShell 运行（会弹出 UAC）。`n" -ForegroundColor Red
    Read-Host "按回车退出"
    exit 1
}

# --- winget ---
$winget = Get-Command winget -ErrorAction SilentlyContinue
if (-not $winget) {
    Write-Host "`n没有 winget（应用安装程序）。请先装它：https://aka.ms/getwinget`n" -ForegroundColor Red
    Read-Host "按回车退出"
    exit 1
}
Good "winget 可用"

function Install-Pkg($id, $name) {
    Step "安装 $name ($id)"
    & winget install --id $id -e --source winget --accept-source-agreements --accept-package-agreements --disable-interactivity
    if ($LASTEXITCODE -eq 0) { Good "$name 完成" }
    elseif ($LASTEXITCODE -eq -1978335189) { Good "$name 已安装，跳过" }
    else { Warn "$name 返回 $LASTEXITCODE，可能已安装或需要手动处理" }
}

# --- Git ---
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Install-Pkg 'Git.Git' 'Git'
} else { Good 'Git 已存在' }

# --- Node ---
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Install-Pkg 'OpenJS.NodeJS.LTS' 'Node.js LTS'
} else { Good "Node 已存在：$(& node --version)" }

# --- MSYS2 ---
$msys = 'C:\msys64'
if (-not (Test-Path "$msys\mingw64\bin\gcc.exe")) {
    Install-Pkg 'MSYS2.MSYS2' 'MSYS2'
    if (-not (Test-Path "$msys\mingw64\bin\gcc.exe")) {
        # winget 有时装到 Packages 目录，找一下
        $found = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Directory -Filter 'MSYS2*' -ErrorAction SilentlyContinue |
            ForEach-Object { Join-Path $_.FullName 'mingw64\bin\gcc.exe' } |
            Where-Object { Test-Path $_ } | Select-Object -First 1
        if ($found) {
            $msys = Split-Path (Split-Path (Split-Path $found))
            Warn "MSYS2 装在 $msys（不是 C:\msys64），3-build.ps1 会自动探测"
        } else {
            Warn 'MSYS2 装完但没找到 gcc，请手动确认安装路径'
        }
    } else { Good 'MSYS2 安装完成' }
} else { Good 'MSYS2 已存在' }

# MSYS2 首次使用要初始化包数据库
if (Test-Path "$msys\usr\bin\bash.exe") {
    Step '同步 MSYS2 包数据库并确保 mingw-w64-x86_64-gcc'
    & "$msys\usr\bin\bash.exe" -lc "pacman -Sy --noconfirm mingw-w64-x86_64-gcc" 2>&1 | Select-Object -Last 3
}

# --- Rust ---
$toolchain = Join-Path $env:USERPROFILE '.rustup\toolchains\1.98.1-x86_64-pc-windows-gnu'
if (-not (Test-Path (Join-Path $toolchain 'bin\rustc.exe'))) {
    Step '安装 Rust 1.98.1 (x86_64-pc-windows-gnu)'
    $init = Join-Path $env:TEMP 'rustup-init.exe'
    try {
        Invoke-WebRequest 'https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-gnu/rustup-init.exe' -OutFile $init -UseBasicParsing
        & $init -y --default-toolchain 1.98.1-x86_64-pc-windows-gnu --profile minimal --default-host x86_64-pc-windows-gnu
        if (Test-Path (Join-Path $toolchain 'bin\rustc.exe')) { Good 'Rust 安装完成' }
        else { Warn 'Rust 装完但没找到 1.98.1-x86_64-pc-windows-gnu，检查 ~/.rustup' }
    } catch {
        Warn "下载 rustup 失败：$_"
        Write-Host "    手动方案：https://rustup.rs 装好后执行`n      rustup toolchain install 1.98.1-x86_64-pc-windows-gnu`n" -ForegroundColor Yellow
    }
} else { Good 'Rust 1.98.1-gnu 已存在' }

# --- 镜像（可选，国内加速）---
Step '配置 npm / cargo 镜像（国内网络建议保留）'
& npm config set registry https://registry.npmmirror.com 2>$null
$cargoDir = Join-Path $env:USERPROFILE '.cargo'
New-Item -ItemType Directory -Force -Path $cargoDir | Out-Null
$cfg = Join-Path $cargoDir 'config.toml'
if (-not (Test-Path $cfg)) {
    @'
[source.crates-io]
replace-with = "ustc"

[source.ustc]
registry = "sparse+https://mirrors.ustc.edu.cn/crates.io-index/"
'@ | Set-Content -Path $cfg -Encoding ASCII
    Good "已写入 $cfg"
} else { Good 'cargo 镜像已存在，未改动' }

Write-Host "`n=== 安装结束，请关掉这个窗口，重新打开 PowerShell 跑 3-build.ps1 ===`n" -ForegroundColor Green
Read-Host "按回车退出"
