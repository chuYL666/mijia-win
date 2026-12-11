#!/usr/bin/env bash
# 构建安卓 APK（arm64）。在云主机上跑：
#   bash scripts/build-android.sh
# 依赖 cloud-env.sh 里的 JDK17 / Android SDK / NDK / Gradle，签名用 keystore/mijia.jks。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [ -f cloud-env.sh ]; then
  # shellcheck disable=SC1091
  source cloud-env.sh
fi
export MIJIA_KEYSTORE="${MIJIA_KEYSTORE:-$ROOT/keystore/mijia.jks}"

# 这台构建机只有 2 核 3G，release 的 LTO + codegen-units=1 会把机器拖死，
# 安卓包改用轻量优化组合，体积略大但能稳定出包。
export CARGO_PROFILE_RELEASE_LTO="${CARGO_PROFILE_RELEASE_LTO:-false}"
export CARGO_PROFILE_RELEASE_CODEGEN_UNITS="${CARGO_PROFILE_RELEASE_CODEGEN_UNITS:-16}"

echo "== 1/3 构建移动端前端 =="
# 前端版本号与 APK versionName 保持一致，检查更新时按这个版本和 Release 比对。
export VITE_APP_VERSION="$(grep '^tauri.android.versionName=' "$ROOT/src-tauri/gen/android/app/tauri.properties" | cut -d= -f2)"
npm run build:mobile

echo "== 2/3 把前端资源放进 APK assets =="
ASSETS=src-tauri/gen/android/app/src/main/assets
rm -rf "$ASSETS"
mkdir -p "$ASSETS"
cp -r dist-mobile/. "$ASSETS/"
cp src-tauri/tauri.conf.json "$ASSETS/tauri.conf.json"
# Android 运行期读的是这份 assets 配置，identifier 与 devUrl 同样要按移动端口径修正。
python3 - "$ASSETS/tauri.conf.json" <<'PY'
import json, sys
path = sys.argv[1]
with open(path, encoding="utf-8") as handle:
    config = json.load(handle)
config["identifier"] = "io.mijiadesktop.monitor"
build = config.setdefault("build", {})
for key in ("devUrl", "beforeDevCommand", "beforeBuildCommand"):
    build.pop(key, None)
build["frontendDist"] = "../dist-mobile"
with open(path, "w", encoding="utf-8") as handle:
    json.dump(config, handle, ensure_ascii=False, indent=2)
PY

# 安卓端配置覆盖（桌面端 tauri.conf.json 不动）：
#   identifier 必须与 Kotlin 包名一致，否则 JNI 符号对不上直接闪退；
#   frontendDist 指向移动端产物，devUrl 置空，避免被当成调试模式去连 localhost:1420。
export TAURI_CONFIG='{"identifier":"io.mijiadesktop.monitor","build":{"frontendDist":"../dist-mobile","devUrl":null,"beforeDevCommand":null,"beforeBuildCommand":null}}'

echo "== 3/3 Gradle 打包 arm64 release =="
cd src-tauri/gen/android
./gradlew :app:assembleArm64Release --no-daemon -Dorg.gradle.jvmargs=-Xmx768m

APK="app/build/outputs/apk/arm64/release/app-arm64-release.apk"
echo
echo "APK: $ROOT/src-tauri/gen/android/$APK"
ls -lh "$APK"
