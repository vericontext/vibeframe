#!/bin/bash
# PostToolUse (Edit|Write): ESLint the edited TypeScript file. An error exits
# 2, which hands the messages back to Claude to fix in the same turn.
# Warnings, other file types, and checkouts without node_modules pass.
set -uo pipefail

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
ESLINT="$ROOT/node_modules/.bin/eslint"
[ -x "$ESLINT" ] || exit 0

if ! OUT=$(cd "$ROOT" && "$ESLINT" --quiet --format compact "$FILE" 2>&1); then
  echo "ESLint errors in ${FILE#"$ROOT"/} (fix them, do not disable the rule):" >&2
  echo "$OUT" | grep -v '^$' | head -10 >&2
  exit 2
fi
exit 0
