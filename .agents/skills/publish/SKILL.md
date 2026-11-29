---
name: publish
description: Publish a tagged VibeFrame release to npm by dispatching the Publish to npm workflow, then verify npm and the GitHub Release.
---

# Publish

Use this skill only when the user asks to publish a release to npm.
Invoking it is the user's approval to publish that one tag; do not publish any other tag in the same run.

The argument is an optional tag (`vX.Y.Z`) and an optional `--dry-run`.
With no tag, publish the newest release tag.

Publishing happens in GitHub Actions (`.github/workflows/publish.yml`), never from this machine.
That workflow checks out the tag, rebuilds, tests, packs, publishes `@vibeframe/mcp-server` and `@vibeframe/cli` with npm Trusted Publishing, and creates the GitHub Release with the `.mcpb` bundle.
Do not run `npm publish` locally, and do not push a tag to trigger it.

## Steps

1. Resolve the tag:

   ```bash
   git fetch --tags --quiet origin
   TAG="${TAG:-$(git tag -l 'v*' --sort=-v:refname | head -1)}"
   VERSION="${TAG#v}"
   ```

2. Check that the tag is ready to publish. Stop and report if any check fails:

   ```bash
   git ls-remote --exit-code --tags origin "refs/tags/$TAG"     # the tag exists on GitHub
   git show "$TAG:package.json" | jq -r .version                # must equal $VERSION
   git show "$TAG:CHANGELOG.md" | grep -F "## [$VERSION]"       # release notes exist
   npm view @vibeframe/cli version
   npm view @vibeframe/mcp-server version
   ```

   If both packages already show `$VERSION`, it is published: say so and stop, unless the GitHub Release is missing (`gh release view "$TAG"`), in which case dispatching again is safe because npm skips versions it already has.
   A tag older than the published version is a mistake; stop and ask.

3. Dispatch the workflow. Pass `dry-run=true` only when the user asked for `--dry-run`:

   ```bash
   gh workflow run publish.yml --ref main -f tag="$TAG" -f dry-run=false
   sleep 5
   RUN_ID=$(gh run list --workflow publish.yml --event workflow_dispatch --limit 1 --json databaseId -q '.[0].databaseId')
   gh run view "$RUN_ID" --json url -q .url
   ```

   Tell the user the run URL, then wait for it in the background (it takes about 3-5 minutes):

   ```bash
   gh run watch "$RUN_ID" --exit-status --interval 30
   ```

4. Verify, after the run succeeds:

   ```bash
   npm view @vibeframe/cli version          # $VERSION
   npm view @vibeframe/mcp-server version   # $VERSION
   gh release view "$TAG" --json name,assets -q '{name: .name, assets: [.assets[].name]}'
   ```

   The release should list `vibeframe-$VERSION.mcpb` and `vibeframe.mcpb`.
   The npm registry can lag for a minute; check again before calling it a failure.

5. If the run failed, read the failing step with `gh run view "$RUN_ID" --log-failed`.
   A failure before "Publish @vibeframe/mcp-server" published nothing, so fix the cause and dispatch again.
   If one package published and the other did not, dispatching the same tag again is safe and finishes the job.

Report the versions now on npm, the release URL, and anything that did not match.
