#!/usr/bin/env bash
# 把构建好的 mijia-desktop.exe 打进便携包：<工作区>/米家Desktop-<版本>-便携版.zip
# 用法：bash scripts/pack-portable.sh
#
# 注意：不能用 bsdtar/Info-ZIP 打 zip —— 它们写中文文件名时用 UTF-8 字节
# 但不设置 zip 的 UTF-8 标志位(0x800)，Windows 资源管理器按 GBK 解码会得到
# 乱码文件名并报「压缩文件夹无效」。这里用 Python zipfile 打包，它会对
# 非 ASCII 文件名自动设置 UTF-8 标志位，Windows 自带解压即可正常打开。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$(dirname "$ROOT")"
VERSION="$(node -e "process.stdout.write(JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8')).version)" "$ROOT/package.json")"
PKG="$OUT/米家Desktop-$VERSION-便携版"
ZIP="$OUT/米家Desktop-$VERSION-便携版.zip"
EXE="$ROOT/src-tauri/target/x86_64-pc-windows-gnu/release/mijia-desktop.exe"

[ -f "$EXE" ] || { echo "缺少构建产物：$EXE（先跑 tauri build）" >&2; exit 1; }
[ -d "$PKG" ] || { echo "缺少便携包目录：$PKG" >&2; exit 1; }

cp "$EXE" "$PKG/mijia-desktop.exe"
rm -f "$ZIP"

python3 - "$PKG" "$ZIP" <<'PY'
import os, stat, sys, zipfile
pkg, out = sys.argv[1], sys.argv[2]
tmp = out + '.tmp'
zf = zipfile.ZipFile(tmp, 'w', zipfile.ZIP_DEFLATED, compresslevel=6)
for root, dirs, files in os.walk(pkg):
    rel = os.path.relpath(root, pkg).replace(os.sep, '/')
    if rel != '.':
        d = zipfile.ZipInfo(rel + '/')
        d.external_attr = (stat.S_IFDIR | 0o755) << 16
        d.compress_type = zipfile.ZIP_STORED
        zf.writestr(d, b'')
    for f in sorted(files):
        fp = os.path.join(root, f)
        arc = rel + '/' + f if rel != '.' else f
        zi = zipfile.ZipInfo(arc)
        zi.external_attr = (stat.S_IFREG | (os.stat(fp).st_mode & 0o777)) << 16
        zi.compress_type = zipfile.ZIP_DEFLATED
        with open(fp, 'rb') as s, zf.open(zi, 'w') as w:
            w.write(s.read())
zf.close()
os.replace(tmp, out)
# 自检：所有非 ASCII 文件名都必须带 UTF-8 标志位
z = zipfile.ZipFile(out)
bad = [i.filename for i in z.infolist() if not i.filename.isascii() and not (i.flag_bits & 0x800)]
if bad:
    raise SystemExit('打包失败：以下文件名缺少 UTF-8 标志位 -> %r' % bad)
print('packed', len(z.namelist()), 'entries, utf8 flag OK')
PY
ls -l "$ZIP"
