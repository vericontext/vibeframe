#!/bin/bash
# Stop: ESLint every changed TypeScript file in the working tree before Claude
# stops, so an edit made through Bash (sed, heredoc, a script) is checked as
# well as one made with Edit/Write. An error exits 2 and Claude continues to
# fix it; the second stop in a row passes, so this never loops.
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
[ "$(echo "$INPUT" | jq -r '.stop_hook_active // false')" = "true" ] && exit 0

CWD=$(echo "$INPUT" | jq -r '.cwd // empty')
ROOT=$(git -C "${CWD:-${CLAUDE_PROJECT_DIR:-.}}" rev-parse --show-toplevel 2>/dev/null) || exit 0
same_repo "$ROOT" || exit 0
ESLINT="$CLAUDE_PROJECT_DIR/node_modules/.bin/eslint"
[ -x "$ESLINT" ] || exit 0
cd "$ROOT" || exit 0

FILES=()
while IFS= read -r file; do
  [ -f "$file" ] && FILES+=("$file")
done < <({ git diff --name-only HEAD; git ls-files --others --exclude-standard; } \
  | grep -E '^(packages/[^/]+/src/|apps/web/).*\.tsx?$' | sort -u)
[ ${#FILES[@]} -eq 0 ] && exit 0

if ! OUT=$("$ESLINT" --quiet --format compact "${FILES[@]}" 2>&1); then
  echo "ESLint errors in changed files (fix them before finishing):" >&2
  echo "$OUT" | grep -v '^$' | head -15 >&2
  exit 2
fi
exit 0
