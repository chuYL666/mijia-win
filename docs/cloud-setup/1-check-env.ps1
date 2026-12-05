<#
  1-check-env.ps1 — 只读检查，不改系统。
  在云电脑上跑这个，先看清楚缺什么再装。
#>

$ErrorActionPreference = 'Continue'
# 进度条会把输出冲成乱码（中文重复字符），关掉
$ProgressPreference = 'SilentlyContinue'
$ok = 0; $bad = 0

function Line($name, $value, $good) {
    $mark = if ($good) { 'OK  ' } else { 'MISS' }
    $color = if ($good) { 'Green' } else { 'Red' }
    # 不用 -f 的宽度说明符：中文按双宽度算会让输出挤在一起
    Write-Host ("[$mark] $name  $value") -ForegroundColor $color
    if ($good) { $script:ok++ } else { $script:bad++ }
}

function Probe($exe) {
    $cmd = Get-Command $exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source } else { return '' }
}

Write-Host "`n=== 米家Desktop 构建环境检查 ===`n" -ForegroundColor Cyan

# --- 基础工具 ---
$git = Probe 'git'
if ($git) {
    $v = (& git --version) 2>$null
    Line 'git' "$v  ($git)" $true
} else { Line 'git' '未安装' $false }

$node = Probe 'node'
if ($node) {
    $v = (& node --version) 2>$null
    $major = 0
    if ($v -match 'v(\d+)') { $major = [int]$Matches[1] }
    Line 'node' "$v  ($node)" ($major -ge 20)
} else { Line 'node' '未安装（需要 20 以上）' $false }

$npm = Probe 'npm'
if ($npm) { Line 'npm' ((& npm --version) 2>$null) $true } else { Line 'npm' '未安装' $false }

# --- Rust ---
$cargo = Probe 'cargo'
if ($cargo) {
    $v = (& cargo --version) 2>$null
    Line 'cargo' "$v  ($cargo)" $true
} else { Line 'cargo' '未安装' $false }

$toolchain = Join-Path $env:USERPROFILE '.rustup\toolchains\1.98.1-x86_64-pc-windows-gnu'
$toolchainOk = Test-Path (Join-Path $toolchain 'bin\rustc.exe')
Line 'rust 1.98.1-gnu' $(if ($toolchainOk) { $toolchain } else { '未安装（需要 x86_64-pc-windows-gnu）' }) $toolchainOk

# --- MSYS2 / gcc ---
$gcc = Probe 'gcc'
if ($gcc) {
    $v = (& gcc --version 2>$null | Select-Object -First 1)
    Line 'gcc' "$v  ($gcc)" $true
} else { Line 'gcc' '未安装（需要 MSYS2 mingw64）' $false }

$msys = 'C:\msys64\mingw64\bin'
Line 'msys2 mingw64' $(if (Test-Path $msys) { $msys } else { '未找到 C:\msys64\mingw64\bin' }) (Test-Path $msys)

$windres = Join-Path $msys 'windres.exe'
Line 'windres' $(if (Test-Path $windres) { $windres } else { '未找到（打包 exe 图标需要）' }) (Test-Path $windres)

# --- WebView2 ---
$wv = Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' -ErrorAction SilentlyContinue
Line 'WebView2' $(if ($wv.pv) { "版本 $($wv.pv)" } else { '未检测到（Win11 通常自带）' }) ([bool]$wv.pv)

# --- 磁盘 ---
$free = [math]::Round((Get-PSDrive C).Free / 1GB, 1)
Line 'C 盘剩余' "$free GB（建议 ≥ 30 GB）" ($free -ge 25)

# --- 网络 ---
$ghOk = $false
try {
    $r = Invoke-WebRequest 'https://api.github.com/repos/chuYL666/mijia-win' -UseBasicParsing -TimeoutSec 10
    $ghOk = $r.StatusCode -eq 200
} catch { $ghOk = $false }
Line 'GitHub 访问' $(if ($ghOk) { '可达' } else { '不可达，需要用离线源码包' }) $ghOk

Write-Host "`n--- 结果：$ok 项正常，$bad 项缺失 ---`n" -ForegroundColor $(if ($bad -eq 0) { 'Green' } else { 'Yellow' })
if ($bad -gt 0) {
    Write-Host "下一步：右键 2-install-env.ps1 → 使用 PowerShell 运行（需要管理员）`n" -ForegroundColor Yellow
} else {
    Write-Host "环境齐全，直接跑 3-build.ps1`n" -ForegroundColor Green
}
