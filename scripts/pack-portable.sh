#!/usr/bin/env bash
# 把构建好的 mijia-desktop.exe 打进便携包：<工作区>/米家Desktop-0.1.0-便携版.zip
# 用法：bash scripts/pack-portable.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$(dirname "$ROOT")"
PKG="$OUT/米家Desktop-0.1.0-便携版"
ZIP="$OUT/米家Desktop-0.1.0-便携版.zip"
EXE="$ROOT/src-tauri/target/x86_64-pc-windows-gnu/release/mijia-desktop.exe"

[ -f "$EXE" ] || { echo "缺少构建产物：$EXE（先跑 tauri build）" >&2; exit 1; }
[ -d "$PKG" ] || { echo "缺少便携包目录：$PKG" >&2; exit 1; }

cp "$EXE" "$PKG/mijia-desktop.exe"
rm -f "$ZIP"
# 用系统自带 bsdtar 生成 zip，避免中文路径在 Git Bash 下被转码
/c/Windows/System32/tar.exe -a -c -f "$ZIP" -C "$PKG" .
ls -l "$ZIP"
