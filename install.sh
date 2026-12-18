#!/bin/sh
# SnipPin 安装/更新脚本：为当前用户安装扩展并设置热键（默认 F1，可 ./install.sh F2 覆盖）
set -e

UUID=snippin@victoryi
HOTKEY="${1:-F1}"
SRC=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

if [ "$(id -u)" = "0" ]; then
    echo "请用普通用户运行，不要使用 root。" >&2
    exit 1
fi
if ! command -v gnome-shell >/dev/null 2>&1; then
    echo "未检测到 GNOME Shell，本工具仅支持 GNOME 桌面。" >&2
    exit 1
fi

mkdir -p "$HOME/.local/share/gnome-shell/extensions"
rm -rf "$DEST"
mkdir -p "$DEST"
cp -r "$SRC"/. "$DEST/"
rm -rf "$DEST/.git"
glib-compile-schemas "$DEST/schemas/"

current=$(gsettings get org.gnome.shell enabled-extensions)
case "$current" in
    *"$UUID"*)
        :
        ;;
    "@as []")
        gsettings set org.gnome.shell enabled-extensions "['$UUID']"
        ;;
    *)
        new=$(printf '%s' "$current" | sed "s|]$|, '$UUID']|")
        gsettings set org.gnome.shell enabled-extensions "$new"
        ;;
esac

gsettings --schemadir "$DEST/schemas" set org.gnome.shell.extensions.snippin trigger "['$HOTKEY']"

echo "安装完成，热键 $HOTKEY。"
echo "首次使用请注销重新登录一次（GNOME 只在启动时发现新扩展）。"
echo "之后升级只需重新执行本脚本，文件监听会自动热重载，无需重登。"
echo "如需 OCR：sudo apt install tesseract-ocr tesseract-ocr-chi-sim"
