---
type: Decision
title: "ADR 0007: Caller Context, Runtime Identity And Remote Runtime Profiles"
description: "How the execution API serves an outside creative application, as built in M6: an opaque, bounded caller context on jobs with one correlation id rule, listing by correlation id, caller context on events and receipts, a stable runtime id, the receipt schema's evolution and version policy, store schema 5, and named remote runtime profiles that hold token references, not tokens."
tags: [adr, architecture, api, runtime, receipts, integration, remote]
---

# ADR 0007: Caller Context, Runtime Identity And Remote Runtime Profiles

- Status: Accepted
- Date: 2026-12-13
- Scope: the M6 changes to the HTTP execution API and the runtime (`caller` on `POST /v1/jobs`, the `correlationId` filter of `GET /v1/jobs`, `caller` on job events and receipts, `runtimeId` on `GET /v1/health` and `runtime.id` on receipts), store schema 5 in `packages/cli/src/jobs/store.ts`, the runtime id file in `packages/cli/src/jobs/paths.ts`, the receipt schema `packages/cli/schemas/execution/receipt.schema.json`, runtime profiles in `packages/cli/src/config/runtime-profiles.ts` and the options of the `vibe job` commands in `packages/cli/src/commands/job.ts`, the SDK types in `packages/sdk`, and the example client in `examples/eikonexus-integration/`

## Context

[ADR 0006](./0006-execution-api-and-sdk.md) gave the runtime a versioned HTTP API, so an application can drive it from its own process.
An application that uses VibeFrame as its execution backend, such as the creative application Eikonexus, needs a few more things from that API:

- to tie each job to its own records (which application sent it, which of its requests, which of its projects) and to find the jobs again from another process that knows only its own reference;
- to see that tie on what comes back: the events it follows and the receipt it keeps;
- to know which runtime answered and ran the work, when it talks to more than one or a runtime is reinstalled;
- to rely on a receipt format that can grow without breaking it, and to know when it must refuse one;
- for an operator, to reach a runtime on another host from the CLI without passing a URL and a token on every command.

M5 left these out on purpose (ADR 0006 lists "the caller context block for integrations beyond a plain correlation id" as not built).
M6 adds them without adding a route, a command or an MCP tool, and without giving VibeFrame any knowledge of the application.
The real Eikonexus application has not been integrated; the example client in `examples/eikonexus-integration/` stands in for it.
This ADR describes the code at commit `e2be790` and later, not a plan.

## Decisions

### Caller context: shape and bounds

`POST /v1/jobs` takes an optional `caller` object with three optional members, `application`, `correlationId` and `externalProjectRef` (`CALLER_FIELDS` in `execution/contract.ts`).
Each member is a non-empty string of at most `MAX_CALLER_FIELD_LENGTH` (256) characters, the bound ADR 0006 already used for the idempotency key and the correlation id.

`callerContext()` in `api/routes.ts` checks it before the engine is called, so a refusal creates no job:

- `caller` that is not a JSON object is a 400 `USAGE_ERROR`;
- a member the runtime does not know is a 400, naming it and the known ones;
- a member that is not a string, is empty, or is longer than the bound is a 400.

The value is copied member by member in the order given and stored as `job.caller`, which is absent when the job was submitted without one.
Characters are not normalized, trimmed or escaped: spaces, non-ASCII text and text that looks like a path or a URL come back byte for byte.

Three members, not a free-form object, because an open map would invite applications to put routing hints, credentials or project data into the runtime, and a fixed shape can be validated strictly and described in the OpenAPI document and the receipt schema.
A string bound keeps a malicious or buggy client from filling the journal through it.

One check, `callerContextProblem()` in `execution/contract.ts`, runs on every submit path: in `api/routes.ts` for the API, in `runtime/runtime.ts` for the loopback transport (used by `vibe job submit` against a local runtime) and in `runtime/executors.ts` before either path is chosen, so the CLI refuses the same values the API refuses.

### Caller context is opaque

The runtime never interprets caller context.
It is validated for shape and length, stored, returned, attached to events, copied into receipts, and its correlation id is compared by string equality when listing; nothing else reads it.
No policy rule, budget, route, path, URL, workspace name or provider parameter is derived from it, so the same request with and without caller context gets the same policy decision and estimate and produces the same output.
VibeFrame keeps no state per application or per project: no registry, no quota and no budget keyed on `application` or `externalProjectRef`.

### One correlation id rule

M5 already had a top-level `correlationId` on submission and on the job.
M6 keeps it as an alias of `caller.correlationId`, so there is one correlation id per job:

- A submission may send the top-level value, the caller's, or both when they are equal; two different values are a 400 `USAGE_ERROR`.
- The job's `correlationId` is the effective one: the top-level value when sent, else the caller's (`engine.submit`).
- `caller` itself is never rewritten: a job submitted the M5 way has a `correlationId` and no `caller`.

The alternative, two independent ids, would leave a client unsure which one a list filters on and which one a receipt carries.
Rewriting `caller` to hold the top-level value would make `caller` no longer what the client sent.

### Listing by correlation id

`GET /v1/jobs?correlationId=<id>` returns the jobs whose effective correlation id equals the value, compared as plain strings with no case folding or trimming (`listJobs({ correlationId })` in the store).
The filter applies before paging, so it composes with `state`, `limit` and `cursor`, and an empty value is no filter.
That is what lets a process that knows only the runtime URL, the API token and its own correlation id find its work after the submitting process went away.
There is no stream across jobs and no filter by `application` or `externalProjectRef`: the application keeps that mapping itself.

### Caller context on events

Every event of a job submitted with caller context carries it as `caller`, in the SSE stream, after a resume with `Last-Event-ID`, and in the JSON list (`jobEvents` in `api/routes.ts`, `eventFrame` in `api/sse.ts`).
It is attached when the event is served, not written into each event in the journal.
A job's caller context cannot change after submission, so the attached value is the same on every frame, and the journal keeps one copy per job instead of one per event.
`JobEvent` in the OpenAPI document gained the optional `caller` member.

### Idempotent replay

Caller context is not part of the request and not part of its hash, like the M5 correlation id.
A replay with the same idempotency key and the same request returns the first job with 200 and `replay: true`, with the caller context it was first submitted with, whatever caller context the replay sent.
A retry after a timeout therefore never starts a second job because its caller context differed, and the first job's records stay what they were.

### Store schema 5

`STORE_SCHEMA_VERSION` is 5.
The `from: 4` migration is the identity: a version 4 job was submitted without caller context, so its ops stay as they are and the journal is rewritten at version 5 on open.
Version 5 adds the optional job field `caller`.
A runtime from before M6 refuses a version 5 journal and asks for an upgrade, as ADR 0003 decided for every newer version.

### Runtime identity

Each state directory has a stable runtime id, `rt_` and 32 lowercase hex digits from `crypto.randomBytes(16)`, kept in `<stateDir>/runtime-id` (`ensureRuntimeId` in `jobs/paths.ts`).

- It is created owner-only, with an exclusive create, the first time a runtime starts on the state directory, and read back on every later start, so it is the same after a restart and different for another state directory.
- A `runtime-id` file that exists but holds no valid id is refused, not replaced, so an id never changes silently.
- `GET /v1/health` reports it as `runtimeId`, `vibe runtime status --json` reads it from the file (also while no runtime runs), and the ready line of `vibe runtime start` prints it.
- The engine stamps it on every job receipt as `runtime: { id }`.

It is an identifier, not a credential: no route accepts it as a token, and knowing it grants nothing.
It names the state directory, not the machine or the process, because the state directory is what holds the jobs, the budget and the receipts; a runtime moved with its state directory to another host keeps its id, and two state directories on one host have two.
A client compares the receipt's `runtime.id` with `runtimeId` from health to know that the runtime it asks is the one that ran the job.

### Caller context and runtime identity on receipts

The engine passes the job's caller context and the runtime id to `buildReceipt` at the two places it builds a job's receipt (`receiptOptions` in `runtime/engine.ts`), the same place it passes the job id.
So the receipts of completed and failed jobs, from `GET /v1/jobs/{id}/receipt` and `GET /v1/receipts/{executionId}` alike, carry:

- `caller`, exactly as submitted, only when the job had one;
- `runtime: { id }`, always for a job's receipt.

A synchronous `vibe operation execute` runs outside a runtime and outside a job, and its receipt carries neither.

### Receipt schema evolution and version policy

`receipt.schema.json` gained `caller` (an object with `additionalProperties: false` and the three bounded strings) and `runtime` (an object with the required `id` and its pattern) as optional members, and `schemaVersion` stays `"1"`.

The version policy for receipts, and for the other bodies the API versions under `CONTRACT_VERSION`:

- **Within a major version, changes are additive.**
  A release may add an optional member or a new enum value (as M5 added `http` to `approvedBy.via`).
  It does not remove or rename a member, change a member's type or meaning, or make an optional member required.
- **Anything else is a new major version** with its own schema file, and a consumer must refuse a major it does not support, naming the version it found and the one it supports.
  The committed fixture `packages/cli/src/execution/fixtures/receipts/newer-major.json` is such a receipt, and the example client's `check-receipt` refuses it.
- **Which schema a strict consumer pins.**
  The receipt schema sets `additionalProperties: false`, so a strict validator holding an older copy of it refuses a newer receipt that carries an added member: a pre-M6 copy refuses an M6 receipt with `caller` or `runtime`.
  A consumer that validates strictly validates against the schema of the VibeFrame version its runtime runs, or a later one, and updates its copy with the runtime.
  The newer schema still accepts older receipts, which the committed `pre-m6.json` fixture checks.
  A consumer that cannot follow upgrades checks `schemaVersion` and reads only the members it needs, ignoring the rest.

Keeping `additionalProperties: false` was preferred over opening the receipt schema: the schema is also VibeFrame's own check that it writes no member it has not declared, and opening it would have let a misspelled member into receipts unnoticed.
The cost is the pinning rule above, which the integration guide states.

The committed receipt fixtures in `packages/cli/src/execution/fixtures/receipts/` are real output of the runtime, with the temporary root replaced, and a test fails when a receipt produced now no longer has the members of the fixture of its kind.

### Remote runtime profiles and token references

The six `vibe job` commands that reach a runtime by URL (`submit`, `inspect`, `list`, `events`, `cancel`, `retry`) also take `--runtime-profile <name>`, or `VIBEFRAME_RUNTIME_PROFILE`, naming a profile under `runtimes` in the user config:

```yaml
runtimes:
  studio:
    url: http://10.0.0.5:8787
    tokenFile: studio-token
  render-box:
    url: http://10.0.0.6:8787
    tokenEnv: RENDER_BOX_RUNTIME_TOKEN
```

- **A profile holds a reference to a token, never the token.**
  `tokenEnv` names an environment variable read when the command runs, and `tokenFile` a file (absolute, `~/`, or relative to the config directory).
  A profile has at most one of them, and a member it does not know, such as an inline `token`, is refused, so a token is not written into a config file that may be shared, synced or committed.
- **A token file is checked like the runtime's own.**
  It must be a regular file of the current user that no other user can read or write, holding one token with no whitespace; otherwise it is refused without being read.
- **A profile's token goes only to its URL.**
  `--runtime-token` and `VIBEFRAME_RUNTIME_TOKEN` are never sent to a profile, and a profile's token never to a URL given otherwise, continuing the M5 rule that a token set for one runtime never reaches a host a flag names.
- **User config only.**
  Profiles are read from the user config (`config.yaml` under `VIBEFRAME_CONFIG_HOME`, else `~/.vibeframe`), never from a project config: a project directory travels with a checkout, and it must not be able to aim one of the user's tokens at a URL of its choosing.
- **One runtime per command.**
  Which runtime a command reaches is decided once, in `runtimeTarget()` in `commands/job.ts`: a flag first (`--runtime-profile`, `--runtime-url` or `--state-dir`, at most one), then the environment (`VIBEFRAME_RUNTIME_PROFILE` or `VIBEFRAME_RUNTIME_URL`, not both), then the local state directory.
  Two selectors, an unknown profile, a profile with `--runtime-token`, and an unusable token source are usage errors reported before any request is sent.
  The resolved profile becomes the M5 `RuntimeTarget`, so the executors and the CLI's HTTP client are unchanged.
- No error or output carries a token.

`vibe job submit` attaches caller context with `--caller-application`, `--caller-correlation-id` and `--caller-project-ref`, and `vibe job list --correlation-id` filters by it, on the local path and over HTTP alike.
The CLI gained no artifact upload or download command; applications use the API, the SDK or `curl` for those.

### Remote operation

Running a runtime on another host needs no new mechanism, only the M5 rules applied with care, and the integration guide documents them:

- the tokens set on the runtime host from the environment or owner-only files, the approval token kept apart from the API token;
- a bind on a private network or VPN address rather than every interface, plain HTTP off loopback only behind TLS or inside an encrypted VPN, and `--api-no-auth` refused off loopback (`API_BIND_UNSAFE`);
- inputs and outputs moved by upload and download only, with `--api-allow-root` kept for callers that share the runtime host's files;
- the host-off boundary of ADR 0003: nothing runs while the host is asleep or powered off, and on the next start recovery puts each job in a stated state, never resubmitting a paid request.

VibeFrame does not terminate TLS, relay or tunnel traffic, or install the runtime as a service.

## What is not built

- Integration with the real Eikonexus application, or any dependency on or change to its repository or the Eidorythm repository.
- Project, asset or user state in VibeFrame, and quotas, budgets, routes or views per application or project.
- Caller context on workflow runs and on synchronous `vibe operation execute` receipts.
- An event stream across jobs or filtered by correlation id, webhooks or callbacks.
- CLI commands to upload or download artifacts.
- TLS termination, relays or tunnels, multiple users, token scopes beyond the two tokens, token rotation without a restart.
- Clients in other languages and a client generated from the OpenAPI document.
- Signed receipts and provenance standards.
- Verification against a real remote host or a live paid provider.

## Consequences

Positive:

- An application can tie every job, event and receipt to its own records, and find its jobs again from a fresh process, without VibeFrame knowing anything about it.
- One correlation id rule covers both submission forms, and M5 clients keep working unchanged.
- A receipt names the runtime that produced it, and a client can tell which runtime it is talking to.
- The receipt schema can grow within version `"1"` under a stated rule, and a consumer knows when to refuse.
- An operator reaches remote runtimes by name, with tokens kept out of config files and sent only to their own URL.

Negative:

- A strict consumer must update its copy of the receipt schema with the runtime, because the schema stays closed.
- Caller context is stored verbatim, so an application that puts personal or secret data in it puts that data in the journal, the events and the receipts; it is the application's to keep such data out.
- The runtime id names the state directory, so a copied state directory reports the same id from two places; the single-writer lock keeps two runtimes off one directory, not off two copies.
- Everything here is verified on one machine, with the runtime and clients as separate processes on loopback; no real remote host and no live provider was used.
