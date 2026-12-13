---
type: Decision
title: "ADR 0001: Keep The Execution Core In TypeScript"
description: "Why the execution contract and its core are built in TypeScript inside the existing CLI package, not in Rust."
tags: [adr, architecture, language]
---

# ADR 0001: Keep The Execution Core In TypeScript

- Status: Accepted
- Date: 2026-12-12
- Scope: the execution contract planned for M1 and the core that runs it

## Context

VibeFrame is adding a versioned execution contract: capability descriptors, validated execution requests, one execute path and versioned receipts.
The M1 slice of that contract is described in [the migration plan](../architecture/migration-plan.md).
Before building it, the core's language has to be chosen, because it decides where the contract lives, how it is shipped and how it is tested.
The question is whether that core should be written in Rust, as a new layer under the existing code, or in TypeScript, next to the code it calls.

The repository at `bf7ec34` gives these facts:

- **The executors already exist in TypeScript.**
  There are 58 exported `execute*` functions in non-test files under `packages/cli/src`.
  `executeImageGenerate` in `packages/cli/src/commands/ai-image.ts` opens an `ImageGenerator`, saves the images and records the take through `withTake` (`packages/cli/src/takes/record.ts`), and it is called by `vibe generate image`, `vibe generate thumbnail`, the MCP tool `generate_image` and the `generate-image` step of `vibe run`.
  The take executors (`executeTakeList`, `executeTakeShow` and `executeTakeLog` in `packages/cli/src/takes/query.ts`, `executeTakePromote`, `executeTakePrune`, `executeTakeSheet` and `executeTakeContinue` in their modules under `packages/cli/src/takes`) hold the spend and provenance logic a receipt links to.
- **The provider boundary is TypeScript.**
  `ImageGenerator` (`packages/ai-providers/src/image/contract.ts`) and `VideoGenerator` (`packages/ai-providers/src/video/contract.ts`) are TypeScript interfaces, every provider request goes through `providerRequest` (`packages/ai-providers/src/shared/http.ts`), and failures are `ProviderError`s with a `kind`.
  Model ids, defaults and prices live in the TypeScript catalog (`packages/ai-providers/src/catalog/catalog.ts`), read through `findModel()` and `defaultModel()`.
- **Tests depend on the JavaScript `fetch`.**
  The fake provider network (`packages/ai-providers/src/testing/fake-provider-network.ts`) replaces only `globalThis.fetch`, so real provider classes and executors run end to end in tests without paid calls, and an unmatched request throws.
  HTTP sent from native code would bypass it.
- **The runtime is Node.js.**
  `engines` is `"node": ">=20"` in the root `package.json`, `packages/cli/package.json` and `packages/mcp-server/package.json`; `.nvmrc` pins 22; CI (`.github/workflows/ci.yml`) tests on Node 20, 22 and 24.
- **Distribution is npm, built on one Linux runner.**
  `.github/workflows/publish.yml` builds on a single `ubuntu-latest` job, packs `@vibeframe/mcp-server` and `@vibeframe/cli` with `pnpm pack`, and publishes them with npm Trusted Publishing.
  It has no per-platform build matrix.
- **Both published packages are esbuild bundles.**
  `packages/cli/build.js` inlines every workspace package, including the private `@vibeframe/ai-providers`, into one `dist/index.js`, and keeps native dependencies (`kokoro-js`, `onnxruntime-node`, `sharp`) external because their `.node` prebuilts cannot be bundled.
  `packages/mcp-server/build.js` bundles the CLI's `tools/manifest` and `tools/adapters/mcp` sources into the server, and for the MCPB Desktop Extension the bundle is the whole install, with no `node_modules` next to it.
- **Heavy media work already runs outside Node.**
  FFmpeg and ffprobe run as external processes through `execSafe` (`execFile`, no shell) in `packages/cli/src/utils/exec-safe.ts`, with 48 direct `execSafe("ffmpeg", ...)` or `execSafe("ffprobe", ...)` calls in 28 non-test files.
  Scene rendering is delegated to `@hyperframes/producer`.
  What stays in the Node process is orchestration: argument validation, HTTP to providers, file I/O, hashing and JSON.
- **There is no Rust toolchain.**
  The repository has no `Cargo.toml` outside `node_modules`, and no workflow under `.github/workflows/` installs Rust.
- **Content hashing already exists.**
  `hashFile` in `packages/cli/src/takes/take.ts` computes sha256 and byte size with `node:crypto`, and takes store it.

## Options

### A. TypeScript core inside `packages/cli`

Build the contract as a TypeScript module in the CLI package, next to the executors it calls, with committed JSON Schemas as the language-neutral description of descriptors, requests and receipts.

### B. Rust core loaded as a Node native addon

Write the contract and execute path in Rust and load it into Node through a native binding.
Executors and providers stay in TypeScript and are called back from Rust, or are ported.

### C. Rust core as a separate binary

Ship a Rust executable that the CLI and the MCP server start as a child process and talk to over stdio or a local socket.

### D. Rewrite the core in Rust

Port the executors, providers, catalog and take graph to Rust and keep TypeScript only for the CLI and MCP surfaces.

## Decision

Option A: the execution core is TypeScript, in `packages/cli`, and the contract's boundary is its committed JSON Schemas rather than a language binding.

Reasons, from the facts above:

- The contract's first job is to call `executeImageGenerate` and read back the take `withTake` wrote.
  In TypeScript that is a function call; in options B and C it is a cross-language call into code that stays in TypeScript anyway, and in option D it is a port of working, tested code.
- Contract tests must reach real adapters through the fake provider network, which works by replacing `fetch`.
  Only option A keeps every provider request inside the JavaScript runtime the harness controls.
- Options B and C need a Rust toolchain in CI, prebuilt binaries for each supported platform, and a way to install the right one (per-platform optional packages or a postinstall download).
  None of that exists: `publish.yml` builds once on Linux.
- Option B cannot be inlined into the esbuild bundles, and the MCPB bundle has no `node_modules` to load a `.node` file from, so the MCP server would need a second distribution path.
- The work a Rust core would speed up is not in the Node process.
  Transcoding and probing run in FFmpeg, rendering runs in Hyperframes, and provider calls wait on the network.

## Consequences

Positive:

- The contract reuses the take graph, the catalog, the provider contracts, `providerRequest`, `ProviderError.kind` and the tool manifest directly, with no second implementation of any of them.
- The CLI and MCP surfaces call the same contract functions, and the MCP server picks up new manifest tools through its existing bundle.
- Distribution, CI and the supported Node versions stay as they are.
- The JSON Schemas let a consumer in any language validate descriptors, requests and receipts without the TypeScript code.

Negative:

- TypeScript types are erased at runtime, so requests and receipts must be validated explicitly (against the descriptor and, in tests, against the JSON Schemas).
- CPU-heavy work done inside the Node process would compete with the event loop.
  Today the only such work on the execution path is hashing, which `hashFile` does with `node:crypto`, whose sha256 runs in native code.
- The core cannot be embedded in a non-Node host as a library; such a host would go through the CLI, the MCP server or a later API.

## When to revisit

Reopen this decision if one of these becomes true:

- A hot path on the execution path is CPU-bound inside Node and cannot move to an external process.
- A required consumer cannot run Node and cannot use the CLI, the MCP server or a later API.
- The publish workflow gains a per-platform build matrix for other reasons, which would remove most of the distribution cost of options B and C.

Even then, the JSON Schemas stay the contract, so a native component could replace one part of the core without changing descriptors, requests or receipts.
