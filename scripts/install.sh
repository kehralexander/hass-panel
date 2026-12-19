#!/usr/bin/env bash
# Developer install: symlink the extension and the Claude skill into place, compile schemas.
# Code changes need a re-login on Wayland; item/settings changes apply live.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
UUID=hass-panel@alexanderkehr.local
EXT_LINK=$HOME/.local/share/gnome-shell/extensions/$UUID
SKILL_LINK=$HOME/.claude/skills/hass-panel

link() {
    local target=$1 link=$2
    mkdir -p "$(dirname "$link")"
    if [[ -L "$link" ]]; then
        ln -sfn "$target" "$link"
    elif [[ -e "$link" ]]; then
        echo "refusing to replace non-symlink $link" >&2
        return 1
    else
        ln -s "$target" "$link"
    fi
    echo "$link -> $target"
}

glib-compile-schemas "$ROOT/extension/schemas"
link "$ROOT/extension" "$EXT_LINK"
link "$ROOT/skill" "$SKILL_LINK"
gnome-extensions enable "$UUID" 2>/dev/null || echo "Log out and back in, then: gnome-extensions enable $UUID"
