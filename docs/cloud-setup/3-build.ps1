<#
  3-build.ps1 — 拉代码 / 装依赖 / 编译。

  用法：
    powershell -ExecutionPolicy Bypass -File .\3-build.ps1
    powershell -ExecutionPolicy Bypass -File .\3-build.ps1 -RepoDir D:\code\mijia-win
#>
param(
    [string]$RepoDir = ''
)

$ErrorActionPreference = 'Continue'
# 进度条会把输出冲成乱码，关掉
$ProgressPreference = 'SilentlyContinue'
function Step($t) { Write-Host "`n>>> $t" -ForegroundColor Cyan }
function Good($t) { Write-Host "    [OK] $t" -ForegroundColor Green }
function Fail($t) { Write-Host "    [FAIL] $t" -ForegroundColor Red }

# ---------- 1. 找工具链 ----------
Step '定位工具链'

$msysBin = ''
foreach ($candidate in @('C:\msys64\mingw64\bin', 'D:\msys64\mingw64\bin')) {
    if (Test-Path (Join-Path $candidate 'gcc.exe')) { $msysBin = $candidate; break }
}
if (-not $msysBin) {
    $found = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Directory -Filter 'MSYS2*' -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName 'mingw64\bin' } |
        Where-Object { Test-Path (Join-Path $_ 'gcc.exe') } | Select-Object -First 1
    if ($found) { $msysBin = $found }
}
if (-not $msysBin) { Fail '找不到 MSYS2 mingw64\bin，请先跑 2-install-env.ps1'; exit 1 }
Good "MSYS2: $msysBin"

# Rust：优先工具链真实目录（避开会联网同步的 cargo 代理）
$rustBin = Join-Path $env:USERPROFILE '.rustup\toolchains\1.98.1-x86_64-pc-windows-gnu\bin'
if (-not (Test-Path (Join-Path $rustBin 'cargo.exe'))) {
    $rustBin = Join-Path $env:USERPROFILE '.cargo\bin'
}
if (-not (Test-Path (Join-Path $rustBin 'cargo.exe'))) { Fail '找不到 cargo，请先跑 2-install-env.ps1'; exit 1 }
Good "Rust: $rustBin"

# 关键：MSYS2 必须在 Rust 之前，否则 gcc 会加载错的 libgcc_s_seh-1.dll 然后静默崩溃
$env:PATH = "$msysBin;$rustBin;$env:PATH"
$env:RUSTUP_HOME = Join-Path $env:USERPROFILE '.rustup'
$env:CARGO_HOME = Join-Path $env:USERPROFILE '.cargo'

$gccVer = (& gcc --version 2>$null | Select-Object -First 1)
$cargoVer = (& cargo --version 2>$null)
Good "gcc: $gccVer"
Good "cargo: $cargoVer"

# ---------- 2. 定位仓库 ----------
Step '定位代码目录'

if (-not $RepoDir) {
    $here = Split-Path -Parent $MyInvocation.MyCommand.Path
    if (Test-Path (Join-Path $here 'mijia-win\package.json')) { $RepoDir = Join-Path $here 'mijia-win' }
    elseif (Test-Path (Join-Path $here 'package.json')) { $RepoDir = $here }
    # 脚本放在仓库里的 docs/cloud-setup/ 时，仓库根是上两级
    elseif (Test-Path (Join-Path $here '..\..\package.json')) { $RepoDir = (Resolve-Path (Join-Path $here '..\..')).Path }
    else { $RepoDir = Join-Path (Get-Location) 'mijia-win' }
}

if (-not (Test-Path (Join-Path $RepoDir 'package.json'))) {
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail '没有 git，无法 clone'; exit 1 }
    Step "克隆 chuYL666/mijia-win 到 $RepoDir"
    & git clone --depth 1 https://github.com/chuYL666/mijia-win.git $RepoDir
    if ($LASTEXITCODE -ne 0) { Fail 'clone 失败。GitHub 不可达的话，用离线源码包解压后再指定 -RepoDir'; exit 1 }
}
Good "代码目录: $RepoDir"
Set-Location $RepoDir

$version = (Get-Content 'package.json' -Raw | ConvertFrom-Json).version
Good "版本 $version"

# ---------- 3. 依赖 ----------
Step '安装前端依赖（npm ci）'
& npm ci
if ($LASTEXITCODE -ne 0) {
    Write-Host '    npm ci 失败，退回 npm install' -ForegroundColor Yellow
    & npm install
    if ($LASTEXITCODE -ne 0) { Fail 'npm 安装失败'; exit 1 }
}
Good '前端依赖就绪'

# ---------- 4. 前端产物 ----------
Step '构建前端（tsc + vite）'
& npm run build
if ($LASTEXITCODE -ne 0) { Fail '前端构建失败'; exit 1 }
Good 'dist 已生成'

# ---------- 5. 编译 exe ----------
Step '编译 Rust（首次约 15 分钟，别中断）'
# 用文件传 --config，避免 PowerShell 把内联 JSON 的引号吃掉
$cfgPath = Join-Path $RepoDir 'tauri.build.json'
'{"build":{"beforeBuildCommand":""}}' | Set-Content -Path $cfgPath -Encoding ASCII

& npx tauri build --no-bundle --target x86_64-pc-windows-gnu --config $cfgPath
$buildExit = $LASTEXITCODE

$exe = Join-Path $RepoDir 'src-tauri\target\x86_64-pc-windows-gnu\release\mijia-desktop.exe'
if ($buildExit -ne 0 -or -not (Test-Path $exe)) {
    Fail '编译失败。常见原因：'
    Write-Host '      · PATH 顺序被别的程序改过（gcc 静默崩溃）' -ForegroundColor Yellow
    Write-Host '      · 有并发的 cargo 在跑，锁住了 target 目录' -ForegroundColor Yellow
    Write-Host '      · 磁盘空间不足（target 全量约 3.2 GB）' -ForegroundColor Yellow
    exit 1
}

$info = Get-Item $exe
Good ("exe 已生成: {0}  ({1:N1} MB)" -f $exe, ($info.Length / 1MB))

# ---------- 6. 验证 ----------
Step '跑单元测试（可选，约 2 分钟）'
& npm test
if ($LASTEXITCODE -eq 0) { Good '测试全部通过' } else { Write-Host '    测试有失败，但 exe 已经编译出来了' -ForegroundColor Yellow }

Write-Host "`n=== 完成 ===`n" -ForegroundColor Green
Write-Host "产物: $exe"
Write-Host "打包便携版（在 Git Bash 里）: bash scripts/pack-portable.sh`n"
