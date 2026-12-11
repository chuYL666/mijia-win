@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 936 >nul 2>&1
title 米家Desktop 一键更新

set "SELF_DIR=%~dp0"
set "RELEASE_URL=https://github.com/chuYL666/mijia-win/releases/download/v1.3.23/mijia-desktop-v1.3.23-windows-x64-portable.zip"
set "ZIP=%~1"
set "TARGET=%~2"

rem ---- 参数解析：第一个参数以 .zip 结尾视为安装包，否则视为目标目录 ----
if not "%ZIP%"=="" (
  if /i not "%ZIP:~-4%"==".zip" (
    set "TARGET=%ZIP%"
    set "ZIP="
  )
)
if "%TARGET%"=="" set "TARGET=%SELF_DIR%"
if not "%TARGET:~-1%"=="\" set "TARGET=%TARGET%\"

echo ==========================================================
echo    米家Desktop 一键更新
echo    先退出旧进程，再用新安装包覆盖程序文件
echo ==========================================================
echo.

rem ---- 1. 确认目标目录 ----
if not exist "%TARGET%mijia-desktop.exe" (
  echo [错误] 目标目录里没有 mijia-desktop.exe：
  echo        %TARGET%
  echo.
  echo 请把本脚本放进 米家Desktop 程序目录（和 mijia-desktop.exe 同一层）
  echo 再双击运行；或者用命令行指定目录：
  echo        更新米家Desktop.cmd "新包.zip" "D:\米家desk\米家Desktop"
  echo.
  goto :fail
)
echo [1/5] 目标目录：%TARGET%

rem ---- 2. 找安装包：同目录 -^> 上级目录 -^> 下载目录 -^> 从 GitHub 下载 ----
if not "%ZIP%"=="" (
  if not exist "%ZIP%" (
    echo [错误] 指定的安装包不存在：%ZIP%
    goto :fail
  )
)
if "%ZIP%"=="" (
  for %%F in (
    "%TARGET%米家Desktop-1.3.23-便携版.zip"
    "%TARGET%mijia-desktop-v1.3.23-windows-x64-portable.zip"
    "%TARGET%..\米家Desktop-1.3.23-便携版.zip"
    "%TARGET%..\mijia-desktop-v1.3.23-windows-x64-portable.zip"
    "%USERPROFILE%\Downloads\米家Desktop-1.3.23-便携版.zip"
    "%USERPROFILE%\Downloads\mijia-desktop-v1.3.23-windows-x64-portable.zip"
  ) do (
    if exist "%%~fF" if "!ZIP!"=="" set "ZIP=%%~fF"
  )
)
if "%ZIP%"=="" (
  echo [2/5] 本地没找到安装包，尝试从 GitHub 下载最新便携包...
  where curl >nul 2>&1
  if errorlevel 1 (
    echo [错误] 系统里没有 curl，无法自动下载。
    echo        请手动到下面的地址下载 zip，放到程序目录后重新运行本脚本：
    echo        %RELEASE_URL%
    goto :fail
  )
  set "ZIP=%TEMP%\mijia-desktop-v1.3.23-windows-x64-portable.zip"
  if exist "!ZIP!" del /f /q "!ZIP!" >nul 2>&1
  curl -L --fail --connect-timeout 20 --retry 3 -o "!ZIP!" "%RELEASE_URL%"
  if errorlevel 1 (
    echo [错误] 下载失败，请检查网络或手动下载：
    echo        %RELEASE_URL%
    goto :fail
  )
) else (
  echo [2/5] 安装包：%ZIP%
)
for %%A in ("%ZIP%") do echo        大小：%%~zA 字节

rem ---- 3. 退出旧进程（先礼后兵：正常关闭 -^> 强制结束）----
echo [3/5] 检查并退出正在运行的旧进程...
set "RUNNING="
tasklist /FI "IMAGENAME eq mijia-desktop.exe" /NH 2>nul | find /i "mijia-desktop.exe" >nul && set "RUNNING=1"
if not defined RUNNING (
  echo        没有正在运行的米家Desktop。
  goto :kill_done
)
echo        发现 mijia-desktop.exe，正在关闭...
taskkill /IM mijia-desktop.exe >nul 2>&1
set /a WAIT=0
:graceful
tasklist /FI "IMAGENAME eq mijia-desktop.exe" /NH 2>nul | find /i "mijia-desktop.exe" >nul
if errorlevel 1 goto :kill_done
set /a WAIT+=1
if !WAIT! GEQ 4 goto :force
ping -n 2 127.0.0.1 >nul
goto :graceful
:force
echo        程序没有响应关闭请求，强制结束...
taskkill /F /IM mijia-desktop.exe >nul 2>&1
:kill_done
rem 解码器是子进程，父进程被杀后可能残留，一并清掉
taskkill /F /IM mijia-media-decoder.exe >nul 2>&1

rem 等文件句柄真正释放，最多约 15 秒
set /a WAIT=0
:waitloop
set "STILL="
tasklist /FI "IMAGENAME eq mijia-desktop.exe" /NH 2>nul | find /i "mijia-desktop.exe" >nul && set "STILL=1"
if not defined STILL goto :killed
set /a WAIT+=1
if !WAIT! GEQ 15 (
  echo [错误] 进程仍未退出，请打开任务管理器手动结束 mijia-desktop.exe 后重试。
  goto :fail
)
ping -n 2 127.0.0.1 >nul
goto :waitloop
:killed
echo        旧进程已退出。

rem ---- 4. 备份旧文件并解压覆盖 ----
echo [4/5] 覆盖程序文件...
if exist "%TARGET%mijia-desktop.exe" (
  copy /y "%TARGET%mijia-desktop.exe" "%TARGET%mijia-desktop.exe.bak" >nul 2>&1
  echo        已备份旧版为 mijia-desktop.exe.bak
)
where tar >nul 2>&1
if errorlevel 1 (
  echo        使用 PowerShell 解压...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '%ZIP%' -DestinationPath '%TARGET:~0,-1%' -Force"
  if errorlevel 1 (
    echo [错误] 解压失败。旧版仍可用（mijia-desktop.exe.bak）。
    echo        如果程序目录在 C:\Program Files 下，请右键以管理员身份运行本脚本。
    goto :fail
  )
) else (
  tar -xf "%ZIP%" -C "%TARGET:~0,-1%" 2>nul
  if errorlevel 1 (
    rem 最常见的原因是本脚本自己就在目标目录、正被 cmd 占用，跳过它再解压一次
    echo        脚本自身被占用，跳过本脚本重试解压...
    tar -xf "%ZIP%" -C "%TARGET:~0,-1%" --exclude "*.cmd" 2>nul
    if errorlevel 1 (
      echo [错误] 解压失败。旧版仍可用（mijia-desktop.exe.bak）。
      echo        如果程序目录在 C:\Program Files 下，请右键以管理员身份运行本脚本。
      goto :fail
    )
  )
)
if not exist "%TARGET%mijia-desktop.exe" (
  echo [错误] 解压后没有找到 mijia-desktop.exe，正在回滚...
  if exist "%TARGET%mijia-desktop.exe.bak" copy /y "%TARGET%mijia-desktop.exe.bak" "%TARGET%mijia-desktop.exe" >nul 2>&1
  goto :fail
)

rem ---- 5. 校验并启动 ----
echo [5/5] 更新完成：
for %%A in ("%TARGET%mijia-desktop.exe") do echo        程序：%%~fA
for %%A in ("%TARGET%mijia-desktop.exe") do echo        时间：%%~tA
echo.
echo 旧版备份保留在 mijia-desktop.exe.bak，确认新版本正常后可自行删除。
echo.
set "RUN="
set /p "RUN=现在启动米家Desktop吗？(Y/N) "
if /i "%RUN%"=="Y" (
  start "" "%TARGET%mijia-desktop.exe"
  echo 已启动。
)
echo.
echo 完成。
pause
exit /b 0

:fail
echo.
echo 更新未完成，原有文件未受影响。
pause
exit /b 1
