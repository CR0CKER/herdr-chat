#!/usr/bin/env bash
# Type-checks the chat view (mods/herdr-chat/main.js) with TypeScript (package.json, locked with
# hashes in package-lock.json) against the declarations Herdr writes beside a mod it runs
# (gpui-kit.d.ts: generated for the running Herdr, never committed). Local only, since CI has no
# Herdr to write them (audit 2026-12-03, M3).
#
# main.js isn't clean yet: the check fails only when the error count rises above the number in
# scripts/typecheck-baseline. When it falls, lower the baseline (--update) in the same commit.
#   scripts/typecheck.sh            # check (exit 1: more errors than the baseline)
#   scripts/typecheck.sh --update   # write a lower count to the baseline
#   scripts/typecheck.sh --list     # print every error as well
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
MOD="$REPO/mods/herdr-chat"
BASELINE="$REPO/scripts/typecheck-baseline"
HERDR="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
mode="${1:-}"
case "$mode" in ""|--update|--list) ;; *) echo "usage: scripts/typecheck.sh [--update|--list]" >&2; exit 2 ;; esac

# The declarations of the Herdr that runs: the installed mod's copy is rewritten by Herdr on every
# start; the one in the repository only when the mod runs from there.
fresh="$HERDR/mods/herdr-chat/gpui-kit.d.ts"
if [ -f "$fresh" ]; then
  cp -- "$fresh" "$MOD/gpui-kit.d.ts"
elif [ ! -f "$MOD/gpui-kit.d.ts" ]; then
  echo "no gpui-kit.d.ts: install the mod (scripts/install.sh) and open a chat in Herdr once" >&2
  exit 2
fi

command -v npm >/dev/null || { echo "typecheck needs Node.js and npm" >&2; exit 2; }
want="$(sed -n 's/.*"typescript": "\([^"]*\)".*/\1/p' "$REPO/package.json")"
tsc="$REPO/node_modules/.bin/tsc"
if [ ! -x "$tsc" ] || ! "$tsc" --version | grep -qF -- "$want"; then
  # npm ci installs exactly the lock, checking every package's hash; no install scripts run.
  (cd "$REPO" && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error)
fi

out="$(mktemp)"
trap 'rm -f -- "$out"' EXIT
status=0
"$tsc" -p "$MOD/jsconfig.json" --pretty false >"$out" 2>&1 || status=$?
count="$(grep -c 'error TS' "$out" || true)"
# tsc exits 1 or 2 when it found errors; anything else, or a failure with none, is tsc itself failing.
if { [ "$status" -ne 0 ] && [ "$count" -eq 0 ]; } || [ "$status" -gt 2 ]; then
  cat "$out" >&2
  echo "tsc failed (exit $status)" >&2
  exit 2
fi
base="$(tr -dc '0-9' <"$BASELINE")"

[ "$mode" = --list ] && cat "$out"
echo "main.js: $count TypeScript errors (baseline $base). Most frequent:"
sed -n 's/.*error \(TS[0-9]*\).*/\1/p' "$out" | sort | uniq -c | sort -rn | head -5

if [ "$count" -gt "$base" ]; then
  echo "More errors than the baseline: fix the new ones (scripts/typecheck.sh --list shows them all)." >&2
  exit 1
fi
if [ "$count" -lt "$base" ]; then
  if [ "$mode" = --update ]; then
    echo "$count" >"$BASELINE"
    echo "Baseline lowered to $count: commit scripts/typecheck-baseline with the change."
  else
    echo "Fewer errors than the baseline: run scripts/typecheck.sh --update and commit the new baseline."
  fi
fi
