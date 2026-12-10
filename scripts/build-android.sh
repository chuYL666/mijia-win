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
npm run build:mobile

echo "== 2/3 把前端资源放进 APK assets =="
ASSETS=src-tauri/gen/android/app/src/main/assets
rm -rf "$ASSETS"
mkdir -p "$ASSETS"
cp -r dist-mobile/. "$ASSETS/"
cp src-tauri/tauri.conf.json "$ASSETS/tauri.conf.json"

echo "== 3/3 Gradle 打包 arm64 release =="
cd src-tauri/gen/android
./gradlew :app:assembleArm64Release --no-daemon -Dorg.gradle.jvmargs=-Xmx1024m

APK="app/build/outputs/apk/arm64/release/app-arm64-release.apk"
echo
echo "APK: $ROOT/src-tauri/gen/android/$APK"
ls -lh "$APK"
