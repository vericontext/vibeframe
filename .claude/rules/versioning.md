---
paths:
  - "package.json"
  - "packages/*/package.json"
  - "apps/*/package.json"
---

# Version Management

All packages (root `package.json`, `packages/*`, `apps/web`) share one version.
Bump it only through the `/release` skill (`.agents/skills/release/SKILL.md`), once per release, as the Conventions section of `AGENTS.md` describes.
Ordinary `feat:` / `fix:` PRs never bump the version.

If you fix versions by hand, keep the order the skill uses:

1. Set every workspace package to the exact new version (release skill, step 4).
2. Rebuild before `pnpm gen:reference`.
   The reference embeds `vibe --version` from `dist`, so regenerating first pins the old version and CI's `gen:reference:check` fails.

Check that all versions match (the output must be one line):

```bash
for f in package.json packages/*/package.json apps/*/package.json; do jq -r '.version' "$f"; done | sort -u
```

## Update Rules

After completing any feature or fix, update:

1. **`docs/roadmap.md`** - Keep public roadmap categories current; avoid internal implementation logs
2. **`docs/models.md`** - Update when adding/changing AI providers or models (SSOT - never duplicate model tables elsewhere)
3. **`README.md`** - Keep tool counts, test counts, feature highlights in sync
4. **`apps/web/app/page.tsx`** - Keep version badge and feature counts in sync
