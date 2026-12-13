#!/bin/bash
# PostToolUse (Edit|Write): ESLint the edited TypeScript file. An error exits
# 2, which hands the messages back to Claude to fix in the same turn.
# Warnings, other file types, and checkouts without node_modules pass.
set -uo pipefail

# Act only on this repository or one of its worktrees: never run tooling
# from a checkout of another repository the command or path points at.
same_repo() {
  local trusted target
  trusted=$(git -C "${CLAUDE_PROJECT_DIR:-}" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
  target=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
  [ "$trusted" = "$target" ]
}

FILE=$(jq -r '.tool_input.file_path // empty')
case "$FILE" in
  *.ts | *.tsx) ;;
  *) exit 0 ;;
esac
case "$FILE" in
  */packages/*/src/* | */apps/web/*) ;;
  *) exit 0 ;;
esac
[ -f "$FILE" ] || exit 0

ROOT=$(git -C "$(dirname "$FILE")" rev-parse --show-toplevel 2>/dev/null) || exit 0
same_repo "$ROOT" || exit 0
ESLINT="$CLAUDE_PROJECT_DIR/node_modules/.bin/eslint"
[ -x "$ESLINT" ] || exit 0

if ! OUT=$(cd "$ROOT" && "$ESLINT" --quiet --format compact "$FILE" 2>&1); then
  echo "ESLint errors in ${FILE#"$ROOT"/} (fix them, do not disable the rule):" >&2
  echo "$OUT" | grep -v '^$' | head -10 >&2
  exit 2
fi
exit 0
