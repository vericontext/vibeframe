#!/bin/bash
# Shared pre-push validation for Claude Code, Codex, and plain Git.
set -uo pipefail

PROJECT_DIR="${VIBEFRAME_PROJECT_DIR:-${CLAUDE_PROJECT_DIR:-}}"
if [ -z "$PROJECT_DIR" ]; then
  PROJECT_DIR=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
fi

ERRORS=()
WARNINGS=()

# 1. Version sync — all package.json files must have the same version.
ROOT_VERSION=$(jq -r '.version' "$PROJECT_DIR/package.json")
for pkg in packages/cli packages/ai-providers packages/mcp-server packages/sdk apps/web; do
  PKG_VERSION=$(jq -r '.version' "$PROJECT_DIR/$pkg/package.json" 2>/dev/null)
  if [ -n "$PKG_VERSION" ] && [ "$PKG_VERSION" != "$ROOT_VERSION" ]; then
    ERRORS+=("Version mismatch: $pkg has $PKG_VERSION, root has $ROOT_VERSION. Fix: /release patch")
  fi
done

# 2. Release coverage - delegated to scripts/release-status.sh so this gate, the
# tag workflow, and the drift detector all judge release state identically. Two
# copies of this logic drifting apart is the bug class that stranded v0.113.25.
#
# Under the release-time-bump policy, unreleased feat:/fix: work on main is
# NORMAL and does not block a push. It is surfaced as a warning so it never goes
# unnoticed. The blocking enforcement lives in release-tag.yml, which refuses to
# tag a version that does not cover HEAD.
LATEST_TAG=""
TAG_VERSION=""
CHANGELOG_HAS_VERSION="true"
RELEASE_JSON=$(cd "$PROJECT_DIR" && bash scripts/release-status.sh --json 2>/dev/null || true)

if [ -n "$RELEASE_JSON" ]; then
  LATEST_TAG=$(echo "$RELEASE_JSON" | jq -r '.latestTag')
  TAG_VERSION=$(echo "$RELEASE_JSON" | jq -r '.tagVersion')
  CHANGELOG_HAS_VERSION=$(echo "$RELEASE_JSON" | jq -r '.changelogHasVersion')
  UNCOVERED_COUNT=$(echo "$RELEASE_JSON" | jq -r '.uncoveredCount')

  if [ "$UNCOVERED_COUNT" -gt 0 ]; then
    UNCOVERED_LIST=$(echo "$RELEASE_JSON" | jq -r '.uncovered[]' | sed 's/^/      /')
    WARNINGS+=("$UNCOVERED_COUNT unreleased feat:/fix: commit(s) since ${LATEST_TAG}. Release with /release patch when ready.
$UNCOVERED_LIST")
  fi
else
  # Checks 2b and 7 below key off LATEST_TAG. If release state could not be
  # computed they would silently pass - a blocking guard vanishing without a
  # sound is the failure mode this whole change exists to remove. Fail loudly.
  ERRORS+=("Could not compute release state. Fix: bash scripts/release-status.sh --json")
fi

# 2b. Non-patch bump guard — during 0.x, patch is the default. A minor/major
# bump must be explicitly justified, otherwise block. This keeps the minor `y`
# from drifting: minor becomes a deliberate, friction-ful choice, not the path
# of least resistance.
if [ -n "$LATEST_TAG" ] && [ "$ROOT_VERSION" != "$TAG_VERSION" ]; then
  ROOT_MAJOR=${ROOT_VERSION%%.*}; ROOT_MINOR=${ROOT_VERSION#*.}; ROOT_MINOR=${ROOT_MINOR%%.*}
  TAG_MAJOR=${TAG_VERSION%%.*}; TAG_MINOR=${TAG_VERSION#*.}; TAG_MINOR=${TAG_MINOR%%.*}
  if [ "$ROOT_MAJOR" != "$TAG_MAJOR" ] || [ "$ROOT_MINOR" != "$TAG_MINOR" ]; then
    BUMP_BODY=$(cd "$PROJECT_DIR" && git log "$LATEST_TAG"..HEAD -E --grep="^chore: bump version" --format="%b" 2>/dev/null || true)
    if [ "${VIBE_ALLOW_MINOR:-}" != "1" ] && ! echo "$BUMP_BODY" | grep -qiE "^Release-Type:[[:space:]]*(minor|major)"; then
      ERRORS+=("Non-patch bump $TAG_VERSION -> $ROOT_VERSION without justification. During 0.x, patch is the default. If this is intentional (new public command namespace, MCP tool family, public API contract, or 1.0 milestone), add a 'Release-Type: minor: <reason>' (or major) trailer to the 'chore: bump version' commit body, or set VIBE_ALLOW_MINOR=1. Otherwise re-bump as patch: /release patch")
    fi
  fi
fi

# 3. No hardcoded version fallbacks in web app.
HARDCODED=$(grep -rn '|| "0\.[0-9]*\.[0-9]*"' "$PROJECT_DIR/apps/web/app/" 2>/dev/null || true)
if [ -n "$HARDCODED" ]; then
  ERRORS+=("Hardcoded version fallback in web app: $HARDCODED")
fi

# 4. MODELS.md SSOT — no stale model IDs in canonical or generated skills.
STALE=$(grep -rn --exclude-dir=sync-check "claude-opus-4-5\|claude-sonnet-4-20\|claude-3-5-haiku\|kling-v1-5" \
  "$PROJECT_DIR/.agents/skills/" "$PROJECT_DIR/.claude/skills/" 2>/dev/null || true)
if [ -n "$STALE" ]; then
  ERRORS+=("Stale model IDs in agent skills. Update to match MODELS.md: $STALE")
fi

# 5. SSOT count sync — tool/provider counts in docs must match source.
if ! (cd "$PROJECT_DIR" && bash scripts/sync-counts.sh --check > /dev/null 2>&1); then
  SYNC_MSG=$(cd "$PROJECT_DIR" && bash scripts/sync-counts.sh --check 2>&1 || true)
  ERRORS+=("SSOT count mismatch. Run 'bash scripts/sync-counts.sh' for actual values. $SYNC_MSG")
fi

# 6. Agent host sync — generated host files must match canonical .agents files.
if ! (cd "$PROJECT_DIR" && pnpm agent-sync:check > /dev/null 2>&1); then
  SYNC_MSG=$(cd "$PROJECT_DIR" && pnpm agent-sync:check 2>&1 || true)
  ERRORS+=("Agent host config drift. Run 'pnpm agent-sync'. $SYNC_MSG")
fi

# 7. CHANGELOG sync - if version changed since last tag, CHANGELOG must contain
# it. release-status.sh anchors the match the same way publish.yml extracts
# release notes, so passing here guarantees a non-empty GitHub Release body.
if [ -n "$LATEST_TAG" ] && [ "$ROOT_VERSION" != "$TAG_VERSION" ] && [ "$CHANGELOG_HAS_VERSION" != "true" ]; then
  ERRORS+=("CHANGELOG.md missing entry for v$ROOT_VERSION. Fix: git-cliff --tag v$ROOT_VERSION -o CHANGELOG.md")
fi

# Run a checked command, capturing combined output. On failure, attach the
# last 5 lines so agents and humans can fix it without manually rerunning.
TMP_LOG=$(mktemp -t vibe-prepush.XXXXXX)
trap 'rm -f "$TMP_LOG"' EXIT
gated_check() {
  local label="$1"
  local fix="$2"
  shift 2
  if ! (cd "$PROJECT_DIR" && "$@" > "$TMP_LOG" 2>&1); then
    local tail_lines
    tail_lines=$(tail -5 "$TMP_LOG" | sed 's/^/      /')
    ERRORS+=("$label failed. Fix: $fix
$tail_lines")
  fi
}

# 8. Lint check.
gated_check "Lint" "pnpm lint" pnpm lint

# 9. Build check.
gated_check "Build" "pnpm build" pnpm build

# 10. Type check.
gated_check "Type check" "pnpm typecheck" pnpm typecheck

# 11. CLI reference sync.
gated_check "docs/cli-reference.md is stale" \
  "pnpm -F @vibeframe/cli build && pnpm gen:reference" \
  pnpm gen:reference:check

# 12. MODELS.md catalog section sync.
gated_check "MODELS.md catalog section is stale" \
  "pnpm gen:models" \
  pnpm gen:models:check

# 13. Doc links, anchors, and the generated docs/index.md.
gated_check "Doc links or docs/index.md" \
  "fix the reported link, or pnpm gen:docs-index" \
  pnpm docs:check

# 14. Package export/package smoke.
gated_check "Package smoke" "pnpm build && pnpm package:check" pnpm package:check

if [ ${#WARNINGS[@]} -gt 0 ]; then
  echo "Pre-push warnings (not blocking):" >&2
  for warn in "${WARNINGS[@]}"; do
    echo "  - $warn" >&2
  done
  echo "" >&2
fi

if [ ${#ERRORS[@]} -gt 0 ]; then
  echo "Pre-push validation failed:" >&2
  for err in "${ERRORS[@]}"; do
    echo "  - $err" >&2
  done
  echo "" >&2
  echo "Fix these issues before pushing. Run 'version-checker' agent for full report." >&2
  exit 2
fi

exit 0
