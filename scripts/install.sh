#!/usr/bin/env bash
# Installs herdr-chat into Herdr's config folder (copies; Herdr reloads mods by itself).
#   scripts/install.sh            # copy mods/herdr-chat (and herdr-chat-gemini) in, add their keys
#                                 # (Shift+Cmd+T: new chat; Shift+Cmd+G: new Gemini chat)
#   scripts/install.sh --remove   # remove it (chats' history in ~/.local/state/herdr-chat stays)
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
HOME_DIR="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
[ -d "$HOME_DIR" ] || { echo "no Herdr config at $HOME_DIR (start Herdr once)" >&2; exit 1; }
if [ "${1:-}" = "--remove" ]; then
  rm -rf -- "$HOME_DIR/mods/herdr-chat" "$HOME_DIR/mods/herdr-chat-gemini"
  [ -f "$HOME_DIR/keys.json" ] && python3 -I -c 'import json,sys; p=sys.argv[1]; k=json.load(open(p)); k.pop("mod:herdr-chat", None); g=k.get("global", {}); [g.pop(x) for x in [x for x, v in g.items() if v in ("mod.open:herdr-chat", "mod.open:herdr-chat-gemini")]]; json.dump(k, open(p, "w"), indent=2); open(p, "a").write("\n")' "$HOME_DIR/keys.json"
  echo "herdr-chat removed."; exit 0
fi
command -v python3 >/dev/null || { echo "herdr-chat needs python3" >&2; exit 1; }
command -v claude >/dev/null || echo "warning: claude (Claude Code) is not on PATH; chats can't start without it" >&2
command -v agy >/dev/null || [ -x "$HOME/.local/bin/agy" ] || echo "note: agy (Antigravity CLI) is not installed; Gemini chats need it (README, \"Gemini chats\")" >&2
command -v ffmpeg >/dev/null || echo "note: dictation (hold Space, /voice) needs ffmpeg (README, \"Dictation\")" >&2
mkdir -p "$HOME_DIR/mods/herdr-chat"
cp "$REPO"/mods/herdr-chat/{main.js,mod.json,bridge.py,acp_shim.py} "$HOME_DIR/mods/herdr-chat/"
mkdir -p "$HOME_DIR/mods/herdr-chat-gemini"
cp "$REPO"/mods/herdr-chat-gemini/{main.js,mod.json} "$HOME_DIR/mods/herdr-chat-gemini/"
mkdir -p "$HOME_DIR/mods/herdr-chat/icons"
cp "$REPO"/mods/herdr-chat/icons/*.svg "$HOME_DIR/mods/herdr-chat/icons/"
# keys.json: add our section (Shift+Tab switches the chat's permission mode); other keys stay.
python3 -I - "$REPO/keys.json" "$HOME_DIR/keys.json" <<'PY'
import json, os, sys
ours, path = json.load(open(sys.argv[1])), sys.argv[2]
keys = json.load(open(path)) if os.path.exists(path) else {}
for section, bindings in ours.items():
    keys.setdefault(section, {}).update(bindings)
text = json.dumps(keys, indent=2, ensure_ascii=False) + "\n"
# Written only when it changes: Herdr rebuilds its keymap on every write of keys.json, which drops
# the chat's own keys (the "/" menu's arrows, Tab, Esc) until a chat binds them again.
if not os.path.exists(path) or open(path).read() != text:
    open(path, "w").write(text)
PY
if command -v herdr-app >/dev/null; then
  for m in herdr-chat herdr-chat-gemini; do herdr-app check "$HOME_DIR/mods/$m" 2>&1 | grep -v '^ *WARN' | tail -1 || true; done
fi
echo "herdr-chat installed. Start a chat: herdr-app do mod.open '{\"name\":\"herdr-chat\"}'"
