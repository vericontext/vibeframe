---
type: Decision
title: "ADR 0003: Durable Jobs And The Local Runtime"
description: "How VibeFrame persists execution requests as durable jobs, runs them in a single-writer local runtime, recovers them after a crash without paying twice, and stores their outputs by content hash, as built in M2."
tags: [adr, architecture, jobs, runtime]
---

# ADR 0003: Durable Jobs And The Local Runtime

- Status: Accepted
- Date: 2026-12-12
- Scope: durable jobs and the local runtime as built in M2 (`packages/cli/src/jobs/`, `packages/cli/src/runtime/`, `video.generate` in `packages/cli/src/execution/`, `vibe job submit|inspect|list|cancel|retry|events`, `vibe runtime start|status`, and the MCP tools `job_submit`, `job_inspect`, `job_list`, `job_cancel`, `job_retry`, `job_events` and `runtime_status`)

## Context

[ADR 0002](./0002-execution-contract.md) gave VibeFrame one execution contract, but every operation behind it was synchronous: the caller waits for the receipt, and nothing survives the calling process.
Video generation does not fit that shape.
A provider accepts the request, works for minutes, and is polled until the clip can be downloaded, and the submit is the paid step.
If the process that submitted it dies, the provider keeps working and billing, and nothing on the machine knows which job to collect.

Before M2 the only record of an asynchronous provider job was a project-local job record in `.vibeframe/jobs/<id>.json`, written by `vibe generate video --no-wait`, `vibe build`, the long-poll MCP tools and a few other commands, and read by `vibe status job` (`packages/cli/src/commands/_shared/status-jobs.ts`).
Those records are per project, are written by whichever process submitted the job, and have no single writer, no state machine and no recovery.

M2 adds durable jobs: an execution request (ADR 0002's `ExecutionRequest`) persisted as a job, run by a separate long-lived runtime process that is the only writer of a transactional job store, and resumed or reconciled after that process stops.
This ADR records the decisions made while building it.
It describes the code at commit `e397805` and later, not a plan.
[ADR 0001](./0001-typescript-core.md) still holds: everything here is TypeScript inside `packages/cli`, with no new dependency.

## Layout

- `packages/cli/src/jobs/` is the dependency-free core: the state machine (`states.ts`), the journal store (`store.ts`), the single-writer lock (`lock.ts`), the content-addressed artifact store (`artifact-store.ts`) and the state directory paths (`paths.ts`).
  It imports nothing from `commands/`; beyond Node built-ins it uses only the config home, the contract's types, the CRC-32 and MIME detection in `execution/`, and `hashFile` from the take graph.
- `packages/cli/src/runtime/` holds the job engine (`engine.ts`), the runtime process (`runtime.ts`), the loopback transport (`protocol.ts`, `server.ts`, `client.ts`) and the executors that the CLI commands and the MCP tools share (`executors.ts`).
- `packages/cli/src/commands/job.ts` and `commands/runtime.ts` are the Commander commands, and `packages/cli/src/tools/manifest/job.ts` defines the MCP tools.
  Each command and its tool call the same executor.

## The state directory

All durable state lives in one state directory.
It resolves from the `--state-dir` flag, else the `VIBEFRAME_RUNTIME_DIR` environment variable, else `<config home>/runtime`, where the config home is `VIBEFRAME_CONFIG_HOME` or `~/.vibeframe` (`resolveStateDir` in `jobs/paths.ts`).
Resolving the path touches nothing on disk, so commands that never use jobs create nothing.
The directory is created with mode 0700 when it does not exist yet; a directory that already exists keeps its mode.

It holds:

- `jobs.journal`: the job store.
- `runtime.lock`: the single-writer lock, which also carries the runtime's endpoint.
- `artifacts/`: the content-addressed artifact store.

Every `vibe job` and `vibe runtime` command and every job tool takes the state directory, so a test or a reviewer can point a whole run at a scratch directory.

## Decisions

### The store is an append-only journal, not SQLite

The job store is one append-only file, `<stateDir>/jobs.journal`, written only by the runtime.
These alternatives were considered and rejected:

- **`node:sqlite`.**
  The engines field is `node >=20` and CI runs Node 20, 22 and 24.
  `node:sqlite` does not exist on Node 20, and on Node 22 and 24 it is still experimental: it prints an experimental warning when loaded, and earlier Node 22 releases need `--experimental-sqlite`.
  Using it would split behavior by Node version or raise the engines floor.
- **A native SQLite addon (for example `better-sqlite3`).**
  The CLI and the MCP server are esbuild bundles, and a `.node` binary cannot be inlined into a bundle.
  The MCPB bundle ships without `node_modules`, and the publish workflow builds once on Linux, so a per-platform, per-ABI prebuilt binary would have to be shipped and selected at run time.
  ADR 0001 rejected native code for the same reasons.
- **WASM SQLite (for example `sql.js` or `wa-sqlite`).**
  It needs a `.wasm` asset beside the single-file bundle, or the binary inlined into it, and it adds a dependency.
  `sql.js` keeps the database in memory and exports the whole file, so it would still need its own durable write path, which is the part a journal already solves.
- **One JSON file per job (the shape of `.vibeframe/jobs`).**
  One transition changes the job and appends an event with a store-wide sequence number.
  With one file per job that is two or more writes in different files, which a crash can leave half done, and the sequence number would need a separate counter file kept in step with them.
  Listing and the idempotency-key index would also need a directory scan on every read.

The journal uses only `node:fs`, `node:crypto` and the CRC-32 the mock image encoder already has, so it runs the same on Node 20, 22 and 24 and bundles into the CLI, MCP and MCPB builds with nothing beside them.

#### Journal format

Line 1 is a header, `{"type":"header","schemaVersion":1}`.
Every later line is one transaction, `{seq, at, ops, crc}`:

- `seq` is the transaction number, starting at 1 and increasing by one per line.
- `ops` is a list of operations, each either `{op:"put", job}` (the whole job after the change) or `{op:"event", event}`.
- `crc` is the CRC-32 of the serialized `ops`.

A commit serializes one transaction, appends it with one write, and calls `fsync` before the in-memory state changes.
If the write or the `fsync` fails, the file is truncated back to its previous length, so the next commit never follows a torn line.
The state is the fold of the journal: the runtime holds it in memory and applies each transaction after it is durable.
A transition and its event are one transaction, so a reader never sees one without the other.

#### Torn tails

On open, every transaction line is parsed and checked against its CRC and its expected `seq`.
A last line that is incomplete, is not valid JSON, fails its CRC or has the wrong `seq` is dropped: it is a commit that never finished, and the job it touched keeps its previous state.
A writable open also truncates it away.
A damaged line anywhere before the last is `STORE_CORRUPT`, and the store refuses to open, because the history after it cannot be trusted.
A runtime killed with SIGKILL mid-commit therefore leaves either the whole transition or none of it.

#### Schema versions and migration on open

`STORE_SCHEMA_VERSION` in `store.ts` is `1`.
`MIGRATIONS` is an ordered list of steps, each rewriting the ops of a journal written at version `from` into the shape of `from + 1`.
It holds one identity step from version 0, so the rewrite path runs from the first release.

A writable open of a journal whose header is older than the current version runs every step in order, writes the migrated journal under the current header to a temporary file beside it, calls `fsync`, renames it over the journal and syncs the directory.
A crash during a migration leaves either the old journal or the new one.
A read-only open migrates in memory and leaves the file alone.
A missing or empty journal is initialised at the current version by a writable open; a read-only open returns an empty view and creates nothing.
A header newer than the build is `STORE_SCHEMA_UNSUPPORTED`, with a message to upgrade VibeFrame.

#### Metadata only

The store holds job metadata, never media.
An artifact is recorded as a reference: `hash` (`sha256` and its value), `bytes`, `mimeType`, the delivered `path` and, for collected outputs, the `storePath` in the artifact store.
`createJob`, `transition`, `patchJob` and `appendEvent` refuse any `ArrayBuffer` or typed array anywhere in their input with `STORE_BINARY_VALUE`.

#### Readers

Only mutations need the runtime.
`vibe job inspect`, `job list`, `job events` and `vibe runtime status` open the journal read-only and fold the complete lines, so they answer whether or not a runtime is running, and they ignore a line a running writer has not finished.
When no runtime is running and a job they return is not terminal, `job inspect`, `job list` and `job events` add a note saying that nothing advances it and how to start the runtime; `runtime status` reports `running: false` with the start command.

The journal is never compacted in M2.
Every transition writes the whole job again, so the file grows with each transition and the open time grows with it.

### One writer per state directory

The runtime takes `<stateDir>/runtime.lock` before it opens the store for writing (`acquireRuntimeLock` in `jobs/lock.ts`).
The lock is created with `O_EXCL` (`wx`) and mode 0600 and holds `{pid, nonce, startedAt}`, where the nonce is 16 random bytes.
Once the runtime listens, it rewrites the lock atomically (temporary file and rename) with its `port` and `token` added.

A second starter that finds the lock judges it:

- **Live**: the pid exists and the endpoint in the lock answers a `ping` with the lock's nonce.
  The start is refused with `RUNTIME_ALREADY_RUNNING`, naming the pid and the state directory, and `vibe runtime start` exits non-zero.
  The running runtime and its lock are untouched.
- **Stale**: the pid does not exist; or it now belongs to a process that started after the lock was written, which is pid reuse (the start time comes from `ps -o lstart=`, which rounds down to the second, so the holder's own process never looks newer than its lock); or the pid is this process's own and no runtime in this process holds that nonce; or the lock still cannot be parsed after a five-second starting window.
  The starter takes it over.
- **Unresponsive**: the holder's original process is alive but has not answered with the lock's nonce by the end of the five-second window, re-probed every 100 ms.
  It may be starting, busy, blocked or hung.
  The start is refused with `RUNTIME_ALREADY_RUNNING` (`responding: false`), and the message says to stop that pid first.
  Silence alone never makes a lock stale: a runtime whose event loop is blocked for a few seconds keeps its lock, so two writers can never share the journal.
  When the start time cannot be read (no `ps`), a silent live holder is refused the same way.

A takeover renames the lock to a name unique to the starter (`runtime.lock.stale.<nonce>`), so of two racing starters only one moves it.
If what it moved is not the lock it judged stale, because another starter replaced it in between, it puts it back with `link`, which never overwrites.
It then creates a fresh lock with `wx`, and repeats the whole judgement at most eight times.

A graceful stop (SIGINT or SIGTERM to `vibe runtime start`) stops accepting connections, lets in-flight work finish, closes the store and removes the lock if it is still its own.
A SIGKILL leaves the lock behind, and the next start finds its pid dead and takes it over.

The state directory itself is checked before anything in it is trusted (`checkStateDir` in `jobs/paths.ts`): it must be a real directory, not a symlink, owned by the current user.
The runtime tightens its own directory to 0700 if it finds it looser; a reader (the client, `job inspect`, `job list`) refuses a directory other users can write, with `STATE_DIR_UNSAFE`, before it reads a lock or a journal from it.
Otherwise another local user could plant a lock that sends clients, and the requests they carry, to a port of their choosing.
There is no `vibe runtime stop` command: the runtime runs in the foreground, and its supervisor sends the signal.

### The state machine

The states are in `jobs/states.ts`:

- `queued`: accepted, waiting for a slot.
- `running`: a synchronous operation executing inside the runtime.
- `submitting`: the submit intent is persisted and the provider request is in flight.
- `waiting_external`: the provider accepted and its job handle is persisted.
- `cancel_requested`: the provider accepted a cancel, and a poll has to confirm it.
- `collecting`: downloading and verifying the output.
- `unknown_external_state`: a submit whose outcome is unknown; the provider may have accepted and billed it.
- `completed`, `failed`, `cancelled`: terminal.

`TRANSITIONS` is the only definition of a legal move.
Some edges are gated: they are accepted only with one named reason.

| From | To | Gate | When |
| --- | --- | --- | --- |
| `queued` | `running` | | a sync job starts |
| `queued` | `submitting` | | an async job starts |
| `queued` | `cancelled` | | cancelled before it started |
| `queued` | `failed` | | allowed by the table; no M2 path takes it (a request refused at start fails from `running` or `submitting`) |
| `running` | `collecting` | | allowed by the table; no M2 path takes it |
| `running` | `completed` | | the operation's receipt passed |
| `running` | `failed` | | the operation failed, or the runtime stopped during a local run |
| `running` | `cancelled` | | allowed by the table; no M2 path takes it |
| `running` | `unknown_external_state` | | the runtime stopped during a paid remote call |
| `submitting` | `waiting_external` | | the provider accepted and returned a job handle |
| `submitting` | `collecting` | | allowed for a provider that answers a submit with a finished result; no M2 provider does |
| `submitting` | `failed` | | refused before anything was sent, or a definitive provider refusal |
| `submitting` | `unknown_external_state` | | an ambiguous submit error, or the runtime stopped before the answer was stored |
| `waiting_external` | `collecting` | | a poll saw the job finish |
| `waiting_external` | `cancel_requested` | | the provider accepted a cancel |
| `waiting_external` | `cancelled` | | a poll saw the provider cancel the job |
| `waiting_external` | `failed` | | a poll saw the provider fail the job |
| `cancel_requested` | `cancelled` | | a poll confirmed the cancel |
| `cancel_requested` | `collecting` | | the job finished before the cancel took effect |
| `cancel_requested` | `waiting_external` | | allowed for a provider that reverts a cancel; no M2 path takes it |
| `cancel_requested` | `failed` | | a poll saw the provider fail the job |
| `collecting` | `completed` | | the output was stored, verified, delivered and its receipt passed |
| `collecting` | `failed` | | the download failed, failed verification or could not be delivered, or the receipt failed |
| `unknown_external_state` | `queued` | `acknowledged_retry` | `job retry --acknowledge-unknown` |
| `unknown_external_state` | `waiting_external` | `reconcile` | a definite answer from the provider about the unknown submit |
| `unknown_external_state` | `failed` | `reconcile` | a definite answer from the provider about the unknown submit |
| `completed` | none | | |
| `failed` | `queued` | `retry` | `job retry`: a new attempt |
| `failed` | `waiting_external` | `retry` | `job retry` of a job that failed after the provider finished: collect again from the same external id |
| `cancelled` | `queued` | `retry` | `job retry`: a new attempt |

Nothing leaves `completed`.
`failed` and `cancelled` are left only with `retry`, and `unknown_external_state` only with `acknowledged_retry` or `reconcile`, so no code path can quietly settle an unknown submit as completed or failed.
The `reconcile` edges are in the table, but no M2 code takes them: none of the registered video providers can be asked about a submit that returned no id, so an unknown submit stays unknown until a person acknowledges a retry.
A later reconcile probe can use the edges without a table change.

The store applies a move only through `canTransition`.
A move outside the table throws `InvalidTransitionError` (`INVALID_TRANSITION`) before anything is written, so the stored job is unchanged.
Each accepted move appends one history entry (`from`, `to`, `at`, `reason`, `attempt`) and one `transition` event in the same transaction.
A `retry` or `acknowledged_retry` move adds one to the job's `attempts`.

### Events

Every job has an event log in the same journal.
An event is `{seq, jobId, at, type, state, data}`, where `seq` is assigned by the store, shared by all jobs and strictly increasing, and `state` is the job's state after the event.
The types are `created`, `transition`, `take_recorded`, `take_settled`, `take_settle_failed`, `usage_recorded`, `poll_failed` (recorded once per distinct non-retryable poll error), `cancel_failed` and `recovered`.
`vibe job events <id> --after <seq>` returns only the events after a sequence number, so a follower can resume where it stopped.

### Execution through the contract

`execute.ts` is split into an exported `prepareOperation()`, which runs every M1 check and refusal and returns either a refusal, a sync run closure or an async plan, and the run.
`executeOperation()` is built on it and behaves as in M1.
The runtime calls `prepareOperation` when a job is submitted, so a refused request creates no job, and again when the job starts, so a request that became invalid in between (for example an output that now exists) fails with a recorded reason instead of running.

`video.generate` joins the contract as its first operation with `executionMode: "async"`.
Its descriptor lists every provider in `VIDEO_GENERATOR_PROVIDERS` with its catalog models, read through `listModels()` and `defaultModel()`, and the plan is built in `execution/video-generate.ts` with no provider or model literal.
`vibe operation execute` on an async operation is refused with a usage error that points to `vibe job submit`.
A receipt built by a job carries the job's id in an optional `jobId` field, added to the receipt schema.

A sync job runs inside the runtime from `running` to its receipt.
An async job reuses `executeVideoGenerate` from `commands/ai-video.ts` with `wait: false`, the same function behind `vibe generate video`.
That function records the take through `withTake` when the provider accepts, and it calls the engine's `onSubmitted` with the provider's job handle.

### Submit ordering and the single-shot submit

The order is what prevents a second paid submit:

1. The job moves `queued` to `submitting` and that transaction is durable before the provider is called.
2. The submit runs inside `withSingleAttempt` (`packages/ai-providers/src/shared/http.ts`), which makes every `providerRequest` in its call tree a single attempt.
   Outside it, `providerRequest` makes up to three attempts, under the request's `ResendPolicy`.
   Since 2026-12-26 a media POST is sent again only when it was certainly not processed (a 429, or no connection was made), so the direct commands no longer resend a paid submit either.
   Polls, downloads and text requests keep their retries.
3. When the provider accepts, `onSubmitted` moves the job to `waiting_external` with the external handle (`VideoJob`: provider, id, model, submit time) in the same transaction, before anything else happens.
4. Only then is the take id recorded on the job, and only then is the job polled.

How a submit ends:

- No API key: `failed` with `API_KEY_MISSING`; nothing was sent.
- A `ProviderError` whose `kind` is `unconfirmed`, `timeout`, `network` or `provider` (a server-side failure such as a 5xx), any other thrown error, or a failure with no kind: `unknown_external_state` with `EXTERNAL_STATE_UNKNOWN`.
  The provider may have received the request.
- Any other `kind` (`auth`, `quota`, `rate-limit`, `likeness`, `moderation`, `invalid-request`, `unsupported`, `model-retired`, `not-found`): `failed`, with cost `0` and basis `none`, because the provider refused the request.
- The provider accepted, but storing the handle failed: `unknown_external_state`, with the external id kept on the job for the record.

The `unknown_external_state` error says that the provider may have accepted and billed the request, that the runtime does not submit it again on its own, and which command retries it.
Its cost is the submit-time estimate with `verified: false`.
The state holds no concurrency slot, and no tick or restart touches it.

### Recovery and reconciliation

When a runtime starts, after the lock and before the first tick, `recover()` walks every job oldest first:

| State found | Action |
| --- | --- |
| `queued` | stays queued and starts when a slot is free |
| `running`, local operation or a mock, free or local provider | `failed` with `RUNTIME_INTERRUPTED`; nothing outside the machine was spent, and `job retry` runs it again |
| `running`, a remote paid provider | `unknown_external_state`: the paid call may have gone through |
| `submitting` | `unknown_external_state`: the request may have reached the provider, but no handle was stored |
| `waiting_external`, `cancel_requested`, `collecting` | a `recovered` event; polling resumes with the stored handle on the next tick, and the job is never submitted again |
| `unknown_external_state` and terminal states | untouched |

Recovery also removes staged artifact files a crash left in `artifacts/tmp/`.

The take of an async submit is written right after the provider accepts it, and linked to the job after that.
A stop between the two leaves a take the job does not know, which would never be settled.
Recovery looks for it among the takes of the job's workspace by the provider job it names (`take.session`), links it with a `take_recorded` event marked `recovered`, and settles it if the job already ended.
A stop before the take was written leaves none to find: the job gets one `take_missing` event, and its cost stays on the job only.

The runtime prints what it recovered in its ready line (`recovery.actions`, `recovery.resumed`, `recovery.sweptTemp`, `recovery.linkedTakes`).

Reconciliation of an external job is polling: every tick polls each job in `waiting_external`, `cancel_requested` or `collecting` that has no work in flight, with `getVideoJob` on the stored handle.
A poll that fails leaves the state alone and is tried again on the next tick.
A charge the provider reports is stored on the job the first time a poll sees it, and metered once (`recordUsage`).

### Cancel

- `queued`: moves to `cancelled` at once.
- `waiting_external`: the engine waits for a poll in flight, then calls the provider's `cancelVideoJob`.
  If the provider accepts, the job moves to `cancel_requested`, and a later poll moves it to `cancelled` (or to `collecting` if the job finished first).
- A provider with no cancel API (Grok and Kling have none), a provider that refuses, or a provider that cannot be opened: the job is not cancelled.
  It keeps its state, the job's `cancelError` records `CANCEL_NOT_SUPPORTED`, `CANCEL_REFUSED` or `CANCEL_FAILED`, a `cancel_failed` event is appended, and the command fails with `CANCEL_NOT_CONFIRMED`.
  The job is still collected when the provider finishes.
- `cancel_requested`: returns the job as it is.
- `running`, `submitting`, `collecting`: refused with `JOB_NOT_CANCELLABLE`.
- `unknown_external_state`: refused with `JOB_NOT_CANCELLABLE`, because there is no provider id to cancel.
- A terminal state: refused with `JOB_ALREADY_TERMINAL`.

### Retry

`job retry` never runs on its own; the runtime has no automatic retry and no backoff.

- A `failed` job that has a provider handle and failed with `ARTIFACT_INTEGRITY_FAILED`, `ARTIFACT_DOWNLOAD_FAILED` or `OUTPUT_DELIVERY_FAILED` moves back to `waiting_external` with reason `retry`.
  The next tick polls the same external id (which also refreshes a download URL that expired) and collects again; the provider is not asked to generate again.
- Any other `failed` job, and a `cancelled` job, moves to `queued` with reason `retry`.
  Its external handle, take id, receipt, artifacts, usage and errors are cleared, and the new attempt submits again and records a new take.
- An `unknown_external_state` job is refused with `RETRY_NEEDS_ACKNOWLEDGEMENT` unless `--acknowledge-unknown` (MCP `acknowledgeUnknown: true`) is given, because a retry can start and bill a second provider job.
  With it, the job moves to `queued` with reason `acknowledged_retry`.
- Every other state is refused with `JOB_NOT_RETRYABLE`.

### Idempotency

`job submit --idempotency-key <key>` makes a submit safe to repeat.
The request is identified by the sha256 of the canonical JSON (sorted keys) of its operation, its params and the working directory paths resolve against.
The same key with the same request returns the existing job with `replay: true` and submits nothing.
The same key with a different request is refused with `IDEMPOTENCY_CONFLICT`, naming the job the key already belongs to.
The key is checked before and after the request is prepared, and the store refuses a second job with a key it already holds.

### Bounded concurrency

Every job in `running`, `submitting`, `waiting_external`, `cancel_requested` or `collecting` holds one slot.
`queued` and `unknown_external_state` hold none.
Queued jobs start oldest first while fewer than `--concurrency` jobs hold a slot, and the default is 4 (`DEFAULT_CONCURRENCY` in `runtime/runtime.ts`).
A job waiting on a provider holds its slot while it waits, so four long video jobs keep a fifth job queued until one of them finishes.
The engine ticks every `--poll-interval` milliseconds, 5000 by default, to start queued jobs and poll waiting ones, and it also starts queued jobs as soon as a slot frees.

### The artifact store

A collected output goes into `<stateDir>/artifacts/` (`jobs/artifact-store.ts`):

1. The bytes are written to `artifacts/tmp/<random>` (mode 0600), hashed with sha256 while they are written, and synced.
   A chunk that would take the total past the declared size, or past 4 GiB when no size was declared, stops the download before it is written.
2. They are checked against what the provider declared: the size (`Content-Length` of a body that was not content-encoded) and the sha-256 digest (`Repr-Digest`, `Content-Digest` or `Digest`), when the server sent them.
   Every video provider in the registry implements `fetchVideo`, which returns the bytes with those declarations (`fetchDeclaredBytes` in `packages/ai-providers/src/shared/http.ts`).
3. Bytes that pass are renamed to `artifacts/sha256/<first two hex characters>/<hash>`, and the directory is synced.
   An existing entry is kept when its bytes still hash to its address and replaced when they do not.
4. A size or digest mismatch deletes the staged file and throws `ArtifactIntegrityError`.
   The job moves to `failed` with `ARTIFACT_INTEGRITY_FAILED`, nothing is stored at any address, and no second submit is sent; `job retry` collects again from the same external id.

No entry therefore sits at an address that does not match its bytes.
`verifyArtifact(stateDir, hash)` re-hashes a stored entry and compares it with its address.

After the store, the verified bytes are copied to the request's `output`, when it named one, without replacing an existing file (`COPYFILE_EXCL`).
An existing file with the same bytes counts as delivered, because an interrupted collect may have copied it already; one with other bytes fails the job with `OUTPUT_DELIVERY_FAILED` and keeps the stored artifact.
The job's artifact records the delivered path and the store path.

Sync operations write their outputs where the request says, as in M1, and their job artifacts are references to those files; they are not copied into the artifact store.
The store keeps everything it is given: M2 has no retention policy, garbage collection or cleanup command.

### The client-to-runtime transport

Mutations (`submit`, `cancel`, `retry`) and the liveness `ping` go to the runtime over TCP on 127.0.0.1, on an ephemeral port (`runtime/server.ts`).
The wire format is newline-delimited JSON: one request line `{id, token, method, params}` and one response line `{id, ok, result}` or `{id, ok:false, error}`, each at most 1 MiB.

Binding to the loopback address keeps the port unreachable from other machines, but any local user can connect to a loopback port.
Every request therefore carries the runtime's access token: 32 random bytes, generated per runtime start, written only into the 0600 lock file in the owner-only state directory, and compared in constant time (both sides hashed with sha256, then `timingSafeEqual`).
A wrong token, a malformed or unknown request, or an oversized line is answered with `RUNTIME_UNAUTHORIZED` or `RUNTIME_PROTOCOL_ERROR` and never reaches the handler that touches the store.

The client (`runtime/client.ts`) reads the lock read-only for the port and token, connects with a two-second timeout and waits up to sixty seconds for the answer.
No lock, a dead pid, an endpoint not published yet or nothing listening is `RUNTIME_NOT_RUNNING`, with the command that starts a runtime on that state directory.

A Unix domain socket in the state directory was considered and rejected.
macOS limits a socket path to about 104 bytes, and a state directory inside a project or a scratch directory easily exceeds that, so the socket would have had to live somewhere else and the state directory would no longer be self-contained.
Loopback TCP with a token from an owner-only file gives the same access restriction and works on every path length.

### The runtime's environment and keys

The runtime runs every job in its own process, with its own environment.
A client sends the operation, its params, its working directory, the surface (`cli` or `mcp`) and the idempotency key, and nothing else: no environment variable and no API key crosses the transport.
One runtime serves jobs from many workspaces, so a key is resolved for the job's workspace each time the runtime calls the provider for it (submit, poll, download, cancel), with `resolveWorkspaceApiKey` in `utils/api-key.ts`: the project or user config found from the job's working directory, then the environment the runtime was launched with, then the `.env` files from the job's working directory upward.
That is the key a CLI command run in the job's directory would use, in the runtime's environment.
The `.env` files around the runtime's own working directory are never read for a job, and `process.env` is never written, so a job from one project cannot be billed to another project's key.
A workspace with no key is refused at submit with `API_KEY_MISSING`, before anything is sent.
The key lives only in memory for the call; it is not in the request, the journal, the events or the receipt.

Paths in the request resolve against the client's working directory, which the request carries.
A job submitted through MCP (`via: "mcp"`) keeps the M1 rule that its inputs and outputs stay inside that workspace.
The output is checked again when the finished job is delivered, before and after its directory is made, because the workspace may have changed between submit and delivery.
The bytes are then written through the symlink-free real path that was checked, and the path is checked once more after the write; if a symlink appeared in it meanwhile, what was written is removed and the job fails with `OUTPUT_DELIVERY_FAILED`.
Node has no `openat`, so this narrows the window between check and write but cannot close it: a directory inside the workspace swapped for a symlink and swapped back within that window is not caught.
The bounds guard against an agent's mistakes; they are not a sandbox against a process racing the runtime on purpose, which could write outside the workspace on its own anyway.

The MCP tools take no state directory: an agent always uses the one the user configured, so it cannot point the client at a directory and a lock of its choosing.
Every MCP tool except `job_submit` sees only jobs whose working directory is inside the agent's workspace; any other job is `JOB_NOT_FOUND`, for reads, cancel and retry alike.
`job_retry` carries the `high` cost tier of `job_submit`, because retrying a failed or cancelled paid job submits it again and is billed again.

### Legacy job records are bridged, not migrated

`.vibeframe/jobs/<id>.json` records and durable jobs live side by side:

- The legacy records stay where they are and keep their `JobRecord` shape (`schemaVersion` `"1"`).
  No migration reads or rewrites them, and the two committed records in this repository are kept.
- `vibe status job` is unchanged: it reads and refreshes legacy records only, needs no runtime, and never reads the journal.
  `vibe job inspect` reads only the journal.
  Ids of both kinds look alike (`job_<base36 time>_<8 hex>`) but are separate namespaces.
- A durable job never writes a legacy record: the engine calls `executeVideoGenerate` directly and never the record writers in `status-jobs.ts`.
- `vibe generate video --no-wait`, `vibe build`, `vibe generate music` and the other existing asynchronous commands keep their current path and keep writing legacy records.
- A take recorded at submit is settled through `settleSubmittedTake` (`takes/settle.ts`) by whichever path owns the provider job: `refreshJobRecord` for a legacy record, the engine for a durable job.
  `settleSubmittedTake` only settles a take whose status is `submitted`, so a second call is a no-op and a take is settled once.

Moving the existing asynchronous commands onto durable jobs is a later decision.

### The host-off boundary

The runtime is a local process.
While its host is off or asleep, or while no runtime is running, nothing happens on the machine: queued jobs do not start, waiting jobs are not polled and outputs are not downloaded.
The provider keeps working on jobs it accepted and may bill them.
When a runtime starts again on the same state directory, recovery runs as above: waiting jobs are polled with their stored handles and collected, and nothing is submitted twice.
A provider that expires results before the runtime returns fails the collect; `job retry` polls the same external id again, and a provider that no longer has the result fails the job truthfully.

The runtime is not installed as a launchd or systemd service and does not start at login.
Starting it, and keeping it running, is up to the user or the agent host.

## Consequences

Positive:

- A job survives the process that submitted it, and a runtime crash at any point loses no job and never sends a second paid submit on its own.
- An unknown submit is explicit, says it may have been billed, and needs a person's acknowledgement to retry.
- The store needs no new dependency and no native code, and it ships in the existing CLI, MCP and MCPB bundles on Node 20, 22 and 24.
- Reads work without a runtime, so an agent can always see what was submitted and what it cost.
- Collected outputs are verified against what the provider declared and stored by content hash, and a retry after a bad download collects again without generating again.
- Every surface uses the same executors, and every existing command, including `vibe status job`, works as before.

Negative:

- The journal is never compacted, and each transition rewrites the whole job, so the file and its open time grow with use.
- The `reconcile` edges have no caller yet, so every unknown submit needs a person to check the provider's dashboard.
- Jobs waiting on a provider hold concurrency slots, so long video jobs can delay local ones.
- Nothing runs while the host sleeps, and the runtime has no service integration.
- The artifact store has no retention policy or garbage collection.
- The submit-time key check and the runtime's key lookup can disagree about project config, which surfaces as `API_KEY_MISSING` after the job was accepted.
- Two job systems exist side by side until the existing asynchronous commands move onto durable jobs.
