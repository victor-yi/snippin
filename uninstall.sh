#!/bin/sh
# SnipPin 卸载脚本
set -e

UUID=snippin@victoryi

gnome-extensions disable "$UUID" 2>/dev/null || true
rm -rf "$HOME/.local/share/gnome-shell/extensions/$UUID"

current=$(gsettings get org.gnome.shell enabled-extensions)
new=$(printf '%s' "$current" | sed "s|, *'$UUID'||; s|'$UUID', *||; s|'$UUID'||")
if [ "$new" != "$current" ]; then
    gsettings set org.gnome.shell enabled-extensions "$new"
fi

echo "已卸载。若之前启用过，请注销重新登录以清除运行中的实例。"
