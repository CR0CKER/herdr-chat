#!/usr/bin/env bash
# Installs herdr-chat into Herdr's config folder (copies; Herdr reloads mods by itself).
#   scripts/install.sh            # copy mods/herdr-chat in, add its keys (Shift+Cmd+T: new chat)
#   scripts/install.sh --remove   # remove it (chats' history in ~/.local/state/herdr-chat stays)
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
HOME_DIR="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
[ -d "$HOME_DIR" ] || { echo "no Herdr config at $HOME_DIR (start Herdr once)" >&2; exit 1; }
if [ "${1:-}" = "--remove" ]; then
  rm -rf -- "$HOME_DIR/mods/herdr-chat"
  [ -f "$HOME_DIR/keys.json" ] && python3 -I -c 'import json,sys; p=sys.argv[1]; k=json.load(open(p)); k.pop("mod:herdr-chat", None); g=k.get("global", {}); [g.pop(x) for x in [x for x, v in g.items() if v == "mod.open:herdr-chat"]]; json.dump(k, open(p, "w"), indent=2); open(p, "a").write("\n")' "$HOME_DIR/keys.json"
  echo "herdr-chat removed."; exit 0
fi
command -v python3 >/dev/null || { echo "herdr-chat needs python3" >&2; exit 1; }
command -v claude >/dev/null || echo "warning: claude (Claude Code) is not on PATH; chats can't start without it" >&2
mkdir -p "$HOME_DIR/mods/herdr-chat"
cp "$REPO"/mods/herdr-chat/{main.js,mod.json,bridge.py} "$HOME_DIR/mods/herdr-chat/"
mkdir -p "$HOME_DIR/mods/herdr-chat/icons"
cp "$REPO"/mods/herdr-chat/icons/*.svg "$HOME_DIR/mods/herdr-chat/icons/"
# keys.json: add our section (Shift+Tab switches the chat's permission mode); other keys stay.
python3 -I - "$REPO/keys.json" "$HOME_DIR/keys.json" <<'PY'
import json, os, sys
ours, path = json.load(open(sys.argv[1])), sys.argv[2]
keys = json.load(open(path)) if os.path.exists(path) else {}
for section, bindings in ours.items():
    keys.setdefault(section, {}).update(bindings)
json.dump(keys, open(path, "w"), indent=2, ensure_ascii=False)
open(path, "a").write("\n")
PY
command -v herdr-app >/dev/null && herdr-app check "$HOME_DIR/mods/herdr-chat" 2>&1 | grep -v '^ *WARN' | tail -1 || true
echo "herdr-chat installed. Start a chat: herdr-app do mod.open '{\"name\":\"herdr-chat\"}'"
