#!/bin/bash
# PreToolUse (Bash): on `git push`, run the shared gate
# (scripts/pre-push-validate.sh, also run by .githooks/pre-push) in the
# checkout being pushed: the directory of `git -C <dir>` or of a leading
# `cd <dir> &&`, else the shell's working directory. A push from a worktree
# checks that worktree, not the main checkout. The gate script always comes
# from the project itself; the pushed checkout is only passed as data, and a
# push from another repository is left alone.
set -uo pipefail

# Act only on this repository or one of its worktrees: never run tooling
# from a checkout of another repository the command or path points at.
same_repo() {
  local trusted target
  trusted=$(git -C "${CLAUDE_PROJECT_DIR:-}" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
  target=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
  [ "$trusted" = "$target" ]
}

INPUT=$(cat)
COMMAND=$(echo "$INPUT" | jq -r '.tool_input.command // empty')

# Only intercept git push commands, with any args between `git` and `push`.
if ! echo "$COMMAND" | grep -qE "(^|[[:space:]|;&])git[[:space:]][^|;&]*(push$|push[[:space:]])"; then
  exit 0
fi

DIR=$(echo "$INPUT" | jq -r '.cwd // empty')
if C_DIR=$(echo "$COMMAND" | grep -oE 'git[[:space:]]+-C[[:space:]]+("[^"]+"|[^[:space:]]+)' | head -1 | sed -E 's/^git[[:space:]]+-C[[:space:]]+//; s/^"(.*)"$/\1/'); [ -n "$C_DIR" ]; then
  DIR="$C_DIR"
elif CD_DIR=$(echo "$COMMAND" | grep -oE '^[[:space:]]*cd[[:space:]]+("[^"]+"|[^[:space:]&;]+)[[:space:]]*&&' | head -1 | sed -E 's/^[[:space:]]*cd[[:space:]]+//; s/[[:space:]]*&&$//; s/^"(.*)"$/\1/'); [ -n "$CD_DIR" ]; then
  DIR="$CD_DIR"
fi
# A relative directory is relative to the shell's working directory.
case "$DIR" in
  /*) ;;
  *) DIR="$(echo "$INPUT" | jq -r '.cwd // "."')/$DIR" ;;
esac

TARGET=$(git -C "$DIR" rev-parse --show-toplevel 2>/dev/null) || TARGET="${CLAUDE_PROJECT_DIR:-}"
same_repo "$TARGET" || exit 0
export VIBEFRAME_PROJECT_DIR="$TARGET"

exec bash "$CLAUDE_PROJECT_DIR/scripts/pre-push-validate.sh"
