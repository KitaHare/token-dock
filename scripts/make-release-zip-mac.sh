#!/usr/bin/env bash
# 把打包好的 macOS 程序做成发布用的整合包：release/TokenDock-mac-<arch>.zip（解压就能用）和它的 SHA256 校验文件。
# zip 里没有外层文件夹，解压后 TokenDock.app、TokenDock-LICENSE.txt、TokenDock-README.md 直接在解压的位置里。
# 用法（先 npm run package）：bash scripts/make-release-zip-mac.sh
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "此脚本只能在 macOS 上运行" >&2
  exit 1
fi

ARCH="$(uname -m)"
if [[ "$ARCH" == "arm64" ]]; then
  TARGET_ARCH="arm64"
else
  TARGET_ARCH="x64"
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SRC_APP="$APP_DIR/release/TokenDock-darwin-$TARGET_ARCH/TokenDock.app"
ZIP_NAME="TokenDock-mac-$TARGET_ARCH.zip"
ZIP_PATH="$APP_DIR/release/$ZIP_NAME"
SHA_PATH="$ZIP_PATH.sha256"

if [[ ! -d "$SRC_APP" ]]; then
  echo "没找到打包好的程序（$SRC_APP），先运行 npm run package" >&2
  exit 1
fi

STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tokendock-stage.XXXXXX")"
VERIFY_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tokendock-verify.XXXXXX")"
trap 'rm -rf "$STAGE_DIR" "$VERIFY_DIR"' EXIT

# 使用 ditto 保留 .app 内部框架符号链接和可执行权限
ditto "$SRC_APP" "$STAGE_DIR/TokenDock.app"
cp "$APP_DIR/LICENSE" "$STAGE_DIR/TokenDock-LICENSE.txt"
cp "$APP_DIR/README.md" "$STAGE_DIR/TokenDock-README.md"

rm -f "$ZIP_PATH" "$SHA_PATH"
ditto -c -k --sequesterRsrc "$STAGE_DIR" "$ZIP_PATH"

HASH="$(shasum -a 256 "$ZIP_PATH" | awk '{print $1}')"
# 和 sha256sum 的格式一样：哈希、两个空格、文件名
printf '%s  %s\n' "$HASH" "$ZIP_NAME" > "$SHA_PATH"

# 核对校验文件，并抽检解压后的 .app 能否通过打包自检
(cd "$APP_DIR/release" && shasum -a 256 -c "$ZIP_NAME.sha256" >/dev/null)
ditto -x -k "$ZIP_PATH" "$VERIFY_DIR"
ELECTRON_RUN_AS_NODE=1 "$VERIFY_DIR/TokenDock.app/Contents/MacOS/TokenDock" \
  "$APP_DIR/scripts/check-package.mjs" \
  "$VERIFY_DIR/TokenDock.app/Contents/Resources/app.asar"

SIZE_MB="$(( ($(stat -f%z "$ZIP_PATH") + 524288) / 1048576 ))"
DISPLAY_PATH="${ZIP_PATH/#$HOME/~}"
echo "整合包：${DISPLAY_PATH}（${SIZE_MB} MB）"
echo "SHA256：${HASH}"
