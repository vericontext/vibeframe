---
type: Reference
title: "HTTP Execution API And SDK"
description: "How to reach the VibeFrame runtime over its versioned HTTP API: starting it with the API options, the URL and the token, the runtime id, the machine's local resources and the local concurrency limit, curl examples for capabilities, routing by constraints and placement, jobs with caller context and the correlation id filter, Server-Sent Events, artifacts and receipts, outcome contracts with their four verdicts, the partial status and the bounded improvement loop, an end-to-end keyless scenario through the CLI and curl, the security rules and their refusals, the TypeScript SDK and its example, and vibe job with --runtime-url or a named --runtime-profile."
tags: [api, sdk, runtime, jobs, routing, outcome, security, remote]
---

# HTTP Execution API And SDK

The VibeFrame runtime (`vibe runtime start`) serves a versioned HTTP API under `/v1`.
An application can use it to discover operations, providers and models, validate and price a request, submit durable jobs, follow their events as Server-Sent Events, upload and download artifacts, and read receipts, without running the CLI.
It answers with the same structured error codes as the CLI and the MCP tools, because the same runtime, policy and budget answer all three.
`@vibeframe/sdk` is a typed TypeScript client for it, and the `vibe job` commands can reach a runtime by its URL too.

The design and its reasons are in [ADR 0006](./adr/0006-execution-api-and-sdk.md), the caller context, the runtime id and runtime profiles in [ADR 0007](./adr/0007-caller-context-runtime-identity-and-remote-profiles.md), routing, placement and local resources in [ADR 0008](./adr/0008-routing-and-placement.md), and outcome contracts and the improvement loop in [ADR 0009](./adr/0009-outcome-contracts-and-bounded-improvement.md).
An application that uses the runtime as its execution backend, possibly on another host, should also read [the integration guide](./integrations/eikonexus.md), which covers caller context, correlation, receipts, compatibility and remote operation end to end.

## Before you start

The commands below run from a checkout of the repository after `pnpm install` and `pnpm build`.
They use the built CLI through a small shell function, and keep everything in one scratch directory, so nothing is written to `~/.vibeframe`:

```sh
REPO=$PWD                       # the repository root
SCRATCH=$(mktemp -d)            # any empty directory
STATE=$SCRATCH/state            # the runtime's state directory
MEDIA=$SCRATCH/media            # a directory API callers may read and write
mkdir -p "$MEDIA" "$SCRATCH/work"
vibe() { node "$REPO/packages/cli/dist/index.js" "$@"; }
```

An installed `vibe` that includes the execution API works the same way.
The examples use `curl`, and `jq` to pick fields out of JSON answers.
Every job below runs on the `mock` image provider, which is free, needs no key and makes no network request.

## Start the runtime

```sh
vibe runtime start --state-dir "$STATE" --api-port 8787 --api-allow-root "$MEDIA" --json
```

Leave it running, and use a second terminal (with the same variables) for the rest.
It prints one JSON line once it accepts requests:

```text
{"command":"runtime start", ...,"data":{"pid":89399,"host":"127.0.0.1","port":59525,"stateDir":"<scratch>/state","runtimeId":"rt_...","concurrency":4,"localConcurrency":{"limit":4,"source":"derived"}, ...,"apiUrl":"http://127.0.0.1:8787","apiTokenFile":"<scratch>/state/api-token", ...}}
```

The API options of `vibe runtime start`:

| Option | Default | What it does |
| --- | --- | --- |
| `--api-host <host>` | `127.0.0.1` | The address the API binds. |
| `--api-port <port>` | `0` | The port; `0` picks a free one, which the ready line reports as `apiUrl`. |
| `--api-token-file <file>` | `<state-dir>/api-token` | Where the bearer token is read from, or written to (owner-only) when missing. |
| `--api-approval-token-file <file>` | `<state-dir>/api-approval-token` | Where the approval token, the only credential that approves a job over HTTP, is read from, or written to (owner-only) when missing. |
| `--api-allow-root <dir>` | none | A directory an API caller's files may be read from and written to; repeat it for more. It may not hold the state directory or a token file, nor lie inside the state directory. |
| `--api-no-auth` | off | Serve the API without a token; refused unless `--api-host` is a loopback address. |
| `--show-api-token` | off | Print the API token in the ready line (`apiToken`); the approval token is never printed. |

### The URL and the token

The URL is `apiUrl` in the ready line, and `vibe runtime status --state-dir "$STATE" --json` reports it too.

Every request needs `Authorization: Bearer <token>`.
The token is `VIBEFRAME_API_TOKEN` when it is set in the runtime's environment, else the content of `--api-token-file`, else of `<state-dir>/api-token`.
That file is created owner-only (mode 0600) on the first start and reused after, so a client configured once keeps working across restarts.
The ready line shows the token only with `--show-api-token`.

```sh
URL=http://127.0.0.1:8787
TOKEN=$(cat "$STATE/api-token")
AUTH="Authorization: Bearer $TOKEN"
```

## Call the API with curl

### Discovery and health

Without the token, every route is refused with 401 and a structured error:

```sh
curl -i "$URL/v1/capabilities"
```

```text
HTTP/1.1 401 Unauthorized
VibeFrame-Schema-Version: 1
WWW-Authenticate: Bearer realm="vibeframe"
...
{"schemaVersion":"1","error":{"code":"RUNTIME_UNAUTHORIZED","message":"The runtime refused the request: missing or wrong bearer token.", ...}}
```

With the token:

```sh
curl -s -H "$AUTH" "$URL/v1/capabilities" | jq '[.capabilities[].operation]'
curl -s -H "$AUTH" "$URL/v1/providers" | jq '[.providers[].id]'
curl -s -H "$AUTH" "$URL/v1/models" | jq '.models[0]'
curl -s -H "$AUTH" "$URL/v1/health" | jq '{status, version, runtimeId, stateDir}'
```

`runtimeId` (`rt_` and 32 hex digits) is the runtime's stable id: it is created in `<state-dir>/runtime-id` on the first start, stays the same across restarts on that state directory, and differs for another one.
`vibe runtime status --json` and the ready line of `vibe runtime start` report it too, and every job receipt carries it as `runtime.id`.
It is an identifier, not a credential, and opens nothing.

### The machine's local resources

`GET /v1/runtime/capabilities` reports what the runtime's machine can run locally:

```sh
curl -s -H "$AUTH" "$URL/v1/runtime/capabilities" | jq -c .capabilities
```

```json
{"ffmpeg":{"available":true,"version":"8.1"},"ffprobe":{"available":true,"version":"8.1"},"cpuCount":10,"memory":{"totalBytes":17179869184,"freeBytes":3659644928},"disk":{"freeBytes":20922163200},"localEndpoints":[],"localConcurrency":{"limit":4,"source":"derived"}}
```

- `ffmpeg` and `ffprobe` say whether each tool answers `-version`, and the version it states.
- `cpuCount`, `memory` and `disk.freeBytes` (on the file system that holds the state directory) are read when asked; a figure that cannot be read is `null`.
- `localEndpoints` lists each configured local generation endpoint by its origin only, with whether it is valid and whether it answered one bounded request (see [Local image endpoint](#local-image-endpoint)).
- `localConcurrency` is how many local jobs (FFmpeg work, the mock provider, a local endpoint) run at once, and whether it was `derived` from the machine or given as an `option`.

`vibe runtime status --state-dir "$STATE" --json` returns the same object as `data.capabilities` (with no runtime running, it detects the resources itself and reports the limit a runtime with the default concurrency would derive), and so does the `runtime_status` MCP tool.
No token, key or endpoint credential appears in any of them.

The local limit defaults to `min(concurrency, max(1, floor(CPUs / 2)), max(1, floor(memory GiB / 2)))`.
Set it with `--local-concurrency <n>` on `vibe runtime start`; it may not be above `--concurrency`:

```sh
vibe runtime start --state-dir "$STATE" --api-port 8787 --api-allow-root "$MEDIA" --concurrency 8 --local-concurrency 2 --json
```

Local jobs over the limit wait in `queued`, and a remote job submitted after them may still start while they wait.

### Validate and estimate

```sh
REQ='{"operation":"image.generate","params":{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat.png"}}'
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -d "$REQ" "$URL/v1/operations/validate" | jq .validated.decision
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -d "$REQ" "$URL/v1/operations/estimate" | jq .estimate.estimate
```

Neither creates a job or writes a file; the mock estimate is exactly `"0.00"`.
Both answers also carry `routing`, the decision that chose the provider: here `policy: "explicit"`, because the request named `mock`.

### Route by constraints

A request that names no provider may carry a `routing` member instead, on `POST /v1/operations/validate`, `/estimate` and `POST /v1/jobs` alike:

| Member | Values |
| --- | --- |
| `policy` | `cheapest` (the lowest catalog estimate among eligible providers) or `preference` (the first eligible provider in `prefer`) |
| `prefer` | provider ids, most preferred first; without `policy` it means `preference` |
| `execution` | `local_only`, `cloud_only`, `prefer_local`, `prefer_cloud` or `any` (the default) |
| `maxCostUsd` | the most one run may cost, a decimal string such as `"0.05"`; a provider priced above it, or without a price, is not eligible |

Every member is optional.
An unknown member or value, `prefer` with `cheapest`, `preference` without `prefer`, or a `prefer` entry the operation does not list is a 400 `USAGE_ERROR`, and no job is created.

The mock provider runs only when a request names it, in `params.provider` or in `prefer`, so this keyless example puts it second in a preference order:

```sh
RREQ='{"operation":"image.generate","params":{"prompt":"a paper boat","width":640,"height":360,"output":"routed.png"},"routing":{"prefer":["openai","mock"]}}'
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -d "$RREQ" "$URL/v1/operations/validate" \
  | jq -c '.validated.routing | {policy, winner, rule, candidates: [.candidates[] | {provider, eligible, reason: .reason.code}]}'
```

```json
{"policy":"preference","winner":{"provider":"mock","model":null,"location":"local"},"rule":"preference: the first eligible provider in the stated order (openai, mock)","candidates":[{"provider":"openai","eligible":false,"reason":"unsupported_parameter"},{"provider":"gemini","eligible":false,"reason":"not_requested"},{"provider":"grok","eligible":false,"reason":"not_requested"},{"provider":"mock","eligible":true,"reason":"eligible"}]}
```

The decision lists every provider the operation offers, in the capability listing's order, each with `eligible`, a `reason` (`code` and `message`), its `estimate` when it was priced, and its `location`.
`winner` is the provider that runs, and `rule` says why in words.
`openai` is out here because it does not take `width` and `height`; with no key for it, its reason would be `missing_key`.
`POST /v1/operations/estimate` returns the same decision beside the estimate, and a job submitted with the request records it:

```sh
ROUTED=$(curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -d "$RREQ" "$URL/v1/jobs" | jq -r .job.id)
curl -s -H "$AUTH" "$URL/v1/jobs/$ROUTED" | jq -c '{state: .job.state, provider: .job.provider, request: .job.request.routing, winner: .job.routing.winner}'
curl -s -H "$AUTH" "$URL/v1/jobs/$ROUTED/receipt" | jq -c '{status: .receipt.status, provider: .receipt.provider, winner: .receipt.routing.winner}'
```

```json
{"state":"completed","provider":"mock","request":{"prefer":["openai","mock"]},"winner":{"provider":"mock","model":null,"location":"local"}}
{"status":"completed","provider":"mock","winner":{"provider":"mock","model":null,"location":"local"}}
```

The job's `routing` and the receipt's `routing` equal what validate returned for the same request, and a job submitted with a routing member gets a `routing_decided` event with the winner, the rule and each candidate's reason code (a job without one keeps the events it had).
A request with no routing member gets a decision too (`policy` `explicit` or `default`), and runs where it always did.

How the members combine:

- **A named provider is never replaced.**
  With `params.provider` set, that provider runs or the request is refused: with the error it always got (a missing key, an unknown model, `POLICY_DENIED`), or with 422 `PROVIDER_NOT_ELIGIBLE` when only the request's own `execution` or `maxCostUsd` excludes it.
- **Placement.**
  `prefer_local` and `prefer_cloud` choose the preferred side when it has an eligible provider and the other side only when it has none, and say so in `placementFallback` and `rule`.
  A policy with `localOnly: true` wins over the request: the effective placement (`placement.effective`) is `local_only`, or `none` for a request that asks for `cloud_only`, and no cloud provider is ever asked.
- **In a durable job**, an attempt that fails with `rate-limit` moves to the next eligible provider when the remaining budget covers its estimate, or waits in `waiting_approval` when the policy holds that provider for approval; too little budget fails the job with `BUDGET_EXCEEDED` naming the provider and the amounts.
  Each step is in `routing.fallback` on the job and the receipt.
  A timeout, a network error or a provider-side error does not move the job, because the provider may have billed it, and a job whose request named its provider never moves.

When no provider can serve the request, it is refused with 422 `NO_ELIGIBLE_PROVIDER` and the whole decision in `data.routing`, and nothing runs:

```sh
curl -s -w '\n%{http_code}\n' -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"operation":"image.generate","params":{"prompt":"x","output":"x.png"},"routing":{"policy":"cheapest","execution":"local_only"}}' \
  "$URL/v1/operations/validate"
```

```text
{"schemaVersion":"1","error":{"code":"NO_ELIGIBLE_PROVIDER","message":"No provider can run image.generate under this request (openai: placement, gemini: placement, grok: placement, mock: named_only). Nothing ran.", ...,"data":{"routing":{...,"candidates":[...],"winner":null, ...}}}}
422
```

`POST /v1/jobs` refuses the same request with the same 422 and creates no job.
The CLI takes the member as `--routing <json>`, or field by field as `--routing-policy`, `--prefer`, `--execution` and `--max-cost-usd`, on `vibe operation validate`, `estimate` and `execute` and on `vibe job submit`; the MCP tools `operation_validate`, `operation_estimate`, `operation_execute` and `job_submit` take it as `routing`.
The same request gets a deep-equal decision from all of them:

```sh
vibe operation estimate image.generate --params '{"prompt":"a red cube","output":"cube.png"}' --routing-policy cheapest --json
```

With no provider key set, this prints `NO_ELIGIBLE_PROVIDER` with `missing_key` and each provider's catalog estimate for the three cloud providers, and `named_only` for the mock.

### Local image endpoint

`image.generate` can run on a model server on your own machine that speaks the OpenAI images API (`POST /v1/images/generations` answered with `b64_json`).
Point the runtime at it with `VIBEFRAME_LOCAL_IMAGE_ENDPOINT` in the runtime's environment, or in the user config (`config.yaml` under `$VIBEFRAME_CONFIG_HOME`, else `~/.vibeframe`):

```yaml
localEndpoints:
  image: http://127.0.0.1:7860
```

- The URL must be `http` or `https` on `localhost`, a `127.x.x.x` address or `::1`; any other host is reported as invalid and never contacted, so "local" always means this machine.
- The environment variable wins over the config, and a project's config is never read for it.
- While it is configured, the capability listing shows provider `local` (location `local`, cost `free`); a request can name it, and routing considers it under any placement but `cloud_only`.
- It is free: under `cheapest` it wins while it answers, and a run records cost zero and no take.
- When it does not answer, it is not eligible (`backend_unavailable`), and a request that names it or allows only local work is refused naming its origin; no cloud provider is tried in its place.
- Only its origin is ever reported; credentials, a path or a query in the configured URL never appear in a listing, a decision, a receipt or an error.

### Submit a job and read it back

```sh
JOB=$(curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -H "Idempotency-Key: guide-boat-1" \
  -d '{"operation":"image.generate","params":{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat.png"},"correlationId":"order-42"}' \
  "$URL/v1/jobs" | jq -r .job.id)
curl -s -H "$AUTH" "$URL/v1/jobs/$JOB" | jq '{state: .job.state, correlationId: .job.correlationId, sha256: .job.artifacts[0].hash.value}'
```

A new job is answered with 201 and `replay: false`.
Sending the same request with the same `Idempotency-Key` again returns the same job with 200 and `replay: true`, and the same key with a different request is refused with 409 `IDEMPOTENCY_CONFLICT`.
The key can also go in the body as `idempotencyKey`.
`correlationId` is your own reference; it is kept on the job and returned by job get and job list.

A job may also carry the caller's context, `caller: {application, correlationId, externalProjectRef}`, each field optional and a non-empty string of at most 256 characters:

```sh
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"operation":"image.generate","params":{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"caller.png"},"caller":{"application":"my-app","correlationId":"order-43","externalProjectRef":"projects/boats"}}' \
  "$URL/v1/jobs" | jq -c '{correlationId: .job.correlationId, caller: .job.caller}'
```

The runtime stores `caller` as given and returns it on the job, on every event of the job and on its receipt, and never interprets it.
A `caller` that is not an object, has a field it does not know, or a value that is not such a string is a 400 `USAGE_ERROR`, and no job is created.
The top-level `correlationId` is an alias of `caller.correlationId`: send one, or the same value in both (different values are a 400), and the job's `correlationId` is the effective one.
A replay with the same idempotency key returns the first job with the caller context it was first submitted with.

The job runs in a runtime-owned workspace, `<state-dir>/workspaces/<id>`, so a relative `output` such as `boat.png` lands there, not in your directory.
To write into an allowed root instead, send an absolute `cwd` inside it:

```sh
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d "{\"operation\":\"image.generate\",\"params\":{\"provider\":\"mock\",\"prompt\":\"into the root\",\"width\":64,\"height\":64,\"output\":\"root.png\"},\"cwd\":\"$MEDIA\"}" \
  "$URL/v1/jobs" | jq .job.state
ls "$MEDIA"
```

List jobs a page at a time; pass `nextCursor` back as `cursor` until it is `null`:

```sh
curl -s -H "$AUTH" "$URL/v1/jobs?limit=1" | jq '{ids: [.jobs[].id], nextCursor}'
curl -s -H "$AUTH" "$URL/v1/jobs?state=completed" | jq '[.jobs[].id]'
```

`limit` is 1 to 200 (default 50), and `state` takes one state or several separated by commas.
`correlationId` lists only the jobs whose correlation id equals it exactly, and composes with `state`, `limit` and `cursor`:

```sh
curl -s -H "$AUTH" "$URL/v1/jobs?correlationId=order-42" | jq '[.jobs[].id]'
```

Cancel and retry are `POST /v1/jobs/{id}/cancel` and `/retry`.
On a job that is already completed, they are refused with 409 and the reason:

```sh
curl -s -X POST -H "$AUTH" "$URL/v1/jobs/$JOB/cancel" | jq .error.code    # "JOB_ALREADY_TERMINAL"
```

### Approve a job

`POST /v1/jobs/{id}/approve` approves a job that waits for approval, and takes only the approval token, a second token the runtime keeps beside the API token.
It is `VIBEFRAME_API_APPROVAL_TOKEN` when set, else the content of `--api-approval-token-file`, else of `<state-dir>/api-approval-token`, created owner-only on the first start like the API token.
The approval token opens no other route, and the API token cannot approve, so you can hand an agent or a script the API token without letting it clear its own spend:

```sh
APPROVE="Authorization: Bearer $(cat "$STATE/api-approval-token")"
curl -s -X POST -H "$AUTH" "$URL/v1/jobs/$JOB/approve" | jq .error.code      # "APPROVAL_NOT_ALLOWED"
curl -s -X POST -H "$APPROVE" "$URL/v1/jobs/$JOB/approve" | jq .job.policy.approvedBy.via   # "http"
```

The job records `approvedBy.via: "http"`.
Keep the approval token with the person or the interface that approves.
On a runtime started with `--api-no-auth` there is no approval token, and nothing approves over HTTP: approve with `vibe job approve <id>`.
An agent over MCP cannot approve at all.

### Follow a job's events

`GET /v1/jobs/{id}/events` is a Server-Sent Events stream.
Each frame's `id` is the event's `seq`, and the stream ends once the job is completed, failed or cancelled:

```sh
curl -s -N -H "$AUTH" "$URL/v1/jobs/$JOB/events"
```

```text
id: 1
event: created
data: {"seq":1,"jobId":"job_...","type":"created","state":"queued",...}

id: 2
event: transition
data: {"seq":2,"jobId":"job_...","type":"transition","state":"running",...}

id: 3
event: transition
data: {"seq":3,"jobId":"job_...","type":"transition","state":"completed",...}
```

To resume after a dropped connection, send the last id you received; the stream starts with the event after it:

```sh
curl -s -N -H "$AUTH" -H "Last-Event-ID: 2" "$URL/v1/jobs/$JOB/events"
```

`?lastEventId=2` does the same for clients that cannot set the header.
Ids are store-wide sequence numbers, so one job's ids increase but can skip numbers; compare them, never count them.
For a job submitted with caller context, every event carries it as `caller`, in the stream, after a resume and in the JSON list.
Closing the stream never cancels the job.
With `Accept: application/json` the same route returns the events once as a list:

```sh
curl -s -H "$AUTH" -H "Accept: application/json" "$URL/v1/jobs/$JOB/events?lastEventId=1" | jq '[.events[].seq]'
```

### Download the output and read the receipt

An artifact's id is the sha256 of its bytes:

```sh
SHA=$(curl -s -H "$AUTH" "$URL/v1/jobs/$JOB" | jq -r '.job.artifacts[0].hash.value')
curl -s -H "$AUTH" -o "$SCRATCH/work/boat.png" "$URL/v1/artifacts/$SHA"
shasum -a 256 "$SCRATCH/work/boat.png"     # the same hash (sha256sum on Linux)
curl -s -H "$AUTH" "$URL/v1/jobs/$JOB/receipt" | jq '{operation: .receipt.operation, status: .receipt.status}'
EXEC=$(curl -s -H "$AUTH" "$URL/v1/jobs/$JOB/receipt" | jq -r .receipt.executionId)
curl -s -H "$AUTH" "$URL/v1/receipts/$EXEC" | jq .receipt.status
```

An unknown artifact or receipt id is a 404 with `ARTIFACT_NOT_FOUND` or `RECEIPT_NOT_FOUND`.
A job's receipt carries `runtime: {id}`, the runtime that ran it, and its `caller` when the job had one; both are optional members of the receipt schema, which stays at version `"1"`.

### Upload and import artifacts

Upload streams the request body into the runtime's artifact store and answers with its reference:

```sh
curl -s -X POST -H "$AUTH" -H "Content-Type: image/png" --data-binary @"$SCRATCH/work/boat.png" "$URL/v1/artifacts" | jq .artifact
```

A job's input parameter may name the `path` the answer gives.
An upload larger than the runtime's limit is refused with 413 `PAYLOAD_TOO_LARGE`, and nothing is stored.

Import puts a file into the store from a path inside an allowed root (absolute, or relative to a root), or from a public `http` or `https` URL:

```sh
cp "$SCRATCH/work/boat.png" "$MEDIA/still.png"
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -d '{"path":"still.png"}' "$URL/v1/artifacts/import" | jq .artifact.id
```

### Outcome contracts

A request may say what its artifact must be, on `POST /v1/operations/validate`, `/estimate` and `POST /v1/jobs` alike, with an `outcome` member beside `params`:

| Member | Values |
| --- | --- |
| `requirements.format` | The MIME type the output's bytes must be, one of the operation's output types, such as `"video/mp4"` or `"image/png"` |
| `requirements.resolution` | `{"width": <pixels>, "height": <pixels>}`, exact |
| `requirements.aspectRatio` | `"W:H"` with positive integers, such as `"16:9"`, within 1% |
| `requirements.durationSeconds` | `{"min"?: <seconds>, "max"?: <seconds>}`, at least one, inclusive, with a fixed 0.1 second tolerance on each side |
| `requirements.audio` | `"required"` or `"absent"` |
| `requirements.artifactCount` | 1 to 100: how many output artifacts the run must deliver |
| `attempts.max` | 1 to 10 attempts in all, the first included; default 1, and more than 1 only in a durable job |
| `maxSpendUsd` | The most every attempt together may cost, a decimal string such as `"0.50"` |
| `semantic.evaluator` | A semantic evaluator to run after the deterministic checks pass; the only one built is `mock`, and none runs by default |

Every member is optional, and a request without `outcome` runs and is receipted exactly as before.
The member is checked before anything runs, the same way on every surface:

- An unknown member, a wrong type, a duration range whose `min` is above its `max`, an unknown evaluator, or a requirement the operation's output cannot have (a duration or an audio track on an image, any requirement on an operation that writes no file) is a 400 `USAGE_ERROR`; the CLI exits 2 with the same error, and the MCP tools return it.
- A first attempt whose estimate is above `maxSpendUsd`, or that has no price to hold against it, is a 403 `POLICY_DENIED` with `data.rule` `outcome_max_spend` or `outcome_unknown_cost`, and no job is created.
- `attempts.max` above 1 on the synchronous `vibe operation execute` (and the `operation_execute` MCP tool) is a `USAGE_ERROR` that names `vibe job submit`: only a durable job makes another attempt.
- Without FFmpeg and ffprobe on the runtime's machine, a contract is refused, because every verdict is measured with them.

The CLI takes the member as `--outcome <json>` on `vibe operation validate`, `estimate` and `execute` and on `vibe job submit`, and the MCP tools `operation_validate`, `operation_estimate`, `operation_execute` and `job_submit` as `outcome`.

#### The four verdicts

After each attempt the runtime measures what it delivered and records four verdicts, each with the checks it ran and, for every check, the `expected` and the `actual` value as text:

1. `execution`: the run (the provider call, the FFmpeg step) succeeded.
2. `integrity`: every output exists, is not empty, starts with a known media signature, is read by ffprobe with at least one stream, and decodes from start to end.
   A file that starts like an MP4 but does not decode fails here, even when the provider reported success.
3. `technical`: the existing technical validation, the bytes are the promised type and the requested size.
4. `compliance`: each requirement against what ffprobe measured, and the number of artifacts.

A verdict that cannot be reached is `skipped` with its `reason`: nothing after a failed `execution` is checked, and `compliance` is not measured on an output that failed `integrity`.
A contract with no `requirements` skips `compliance`.

The receipt's `status` follows from them:

| Status | When |
| --- | --- |
| `completed` | Every verdict passed (or was skipped because the contract has no requirements). |
| `partial` | The artifacts are whole media, but a requirement is unmet, or fewer artifacts arrived than `artifactCount`. The error is `OUTCOME_UNMET`. |
| `failed` | The run, the integrity of an output, or its technical validation failed (`INTEGRITY_FAILED`, `VALIDATION_FAILED`, or the run's own error). |

`partial` appears only under an outcome contract.
A partial receipt keeps its artifacts, which are whole and may still be useful, but it is not a success: `vibe operation execute` exits non-zero and prints it in its error envelope, and a durable job whose outcome is unmet ends in state `failed` with error code `OUTCOME_UNMET`, never `completed`.

#### The receipt's outcome section

A receipt of a request with a contract carries `outcome`:

| Member | What it holds |
| --- | --- |
| `contract` | The contract as asked. |
| `verdicts` | The four verdicts of the last attempt. |
| `semantic` | The semantic record of the last attempt. |
| `attempts` | One entry per attempt, oldest first: `attempt`, `provider`, `model`, `outputs`, `cost` (`status`, `usd` as a decimal string, `basis`), `verdicts`, `semantic`, and `error` when it failed. |
| `submissions` | How many times the provider (or the local step) was asked to run. |
| `stopReason` | Why no further attempt was made (below). |
| `stopDetail` | Optional: a `message`, the failure `kind`, and for a budget stop `estimateUsd` and `remainingUsd` as decimal strings. |

The section is an optional member of `receipt.schema.json`, which stays at version `"1"`.
A job under a contract also has `outcome` on the job itself (the evidence so far, the stop reason, and the pending next attempt while there is one), on `GET /v1/jobs/{id}` and `vibe job inspect`.

#### Semantic evaluation

Semantic evaluation is off by default: without `semantic.evaluator`, the section's `semantic.status` is `not_performed` with the reason.
With `"semantic": {"evaluator": "mock"}` the evaluator runs once every deterministic verdict passed, and its record is marked `probabilistic: true` and names the evaluator (`id` and `version`), its `score` from 0 to 1, its `issues`, its `limitations` and its `evidence`.
The `mock` evaluator is deterministic and free, and it does not look at the pixels or the sound: it only checks that the artifact is the kind of media the operation makes, and its limitations say so.
It is not called when a deterministic verdict failed (the record says which), and a failing semantic verdict changes neither the status nor the number of attempts.
The receipt's `validation.semantic.status` reads `performed` only when the evaluator ran, so a receipt never says both.
No model-backed evaluator is built.

#### One attempt on the CLI

With the runtime from above still running, in a second terminal, make a still and then a two-second mock clip against a contract that asks for four to six seconds:

```sh
cd "$SCRATCH/work"
vibe operation execute image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"frame.png"}' --json > /dev/null
vibe operation execute video.generate \
  --params '{"provider":"mock","prompt":"a paper boat drifts","image":"frame.png","duration":2,"output":"short.mp4"}' \
  --outcome '{"requirements":{"format":"video/mp4","durationSeconds":{"min":4,"max":6}}}' --json 2> partial.json; echo "exit $?"
jq -c '.data.receipt | {status, error: .error.code, verdicts: (.outcome.verdicts | map_values(.status)), semantic: .outcome.semantic.status}' partial.json
jq -c '.data.receipt.outcome.verdicts.compliance.checks' partial.json
```

```text
exit 1
{"status":"partial","error":"OUTCOME_UNMET","verdicts":{"execution":"passed","integrity":"passed","technical":"passed","compliance":"failed"},"semantic":"not_performed"}
[{"name":"format","status":"passed","expected":"video/mp4","actual":"video/mp4 (ffprobe: mov,mp4,m4a,3gp,3g2,mj2)"},{"name":"duration","status":"failed","expected":"4 to 6 s, inclusive, with 0.1 s tolerance","actual":"2.000 s"}]
```

The provider call succeeded and the clip is whole, so `execution`, `integrity` and `technical` passed; only `compliance` failed, with the range and the measured duration.

#### The improvement loop

In a durable job, a contract with `attempts.max` above 1 may make further attempts of the same request.
After every attempt the runtime checks, in this order, and the first that applies stops the attempts:

1. The outcome is met: the job completes (`outcome_met`).
2. The attempt limit is reached: `attempts.max`, or the policy's `maxAttempts` when it is lower (`attempts_exhausted`).
3. A routed request whose attempt failed with a retryable provider error falls back to the next provider as described in [Route by constraints](#route-by-constraints), under the same budget and approval rules.
4. The failure is not retryable (`not_retryable`, with the error `kind` in `stopDetail`): a provider error kind such as `auth` or `invalid-request`, a timeout, network or provider error after the request may have reached a remote provider (it may have billed it), a policy refusal or a local failure, or an unmet requirement the request itself rules out, such as a clip that measures exactly the `duration` the request asked for.
5. The attempt's artifact failed exactly as the one before it, the same checks with the same measured values (`stalled`); a provider refusal such as a rate limit produced no artifact and is never a stall.
6. The next attempt's estimate does not fit what is left of `maxSpendUsd` after the settled costs of the attempts so far (`budget_exhausted`, with `estimateUsd` and `remainingUsd`).
7. The shared spend limit or the workflow run's budget cannot reserve the next attempt (`budget_exhausted`; the job's error is `BUDGET_EXCEEDED`).

Otherwise the runtime prices the same request again, reserves its estimate in the budget ledger and queues it, in one store commit and before anything is sent.
A next attempt whose estimate is above the policy's approval threshold waits in `waiting_approval` with nothing sent: `vibe job approve <id>`, or `POST /v1/jobs/{id}/approve` with the approval token, sends exactly one more attempt, and `vibe job reject <id>` ends the job with the evidence so far and `approval_rejected`.
An agent over MCP cannot approve it.

The bounds, together:

- At most `attempts.max` attempts, never more than 10; with `attempts.max` 2 and the same failure twice, the stop reason is `attempts_exhausted`, and with 3 or more it is `stalled` after the second attempt.
- Every attempt is priced, reserved before it is sent and settled when it ends, so the shared limit and a workflow run's budget hold across attempts, and after the job ends nothing stays reserved.
- Every attempt sends the prompt and parameters you gave; nothing is rewritten, and an unmet requirement never moves the job to another provider.
- A submit whose acceptance is unknown ends in `unknown_external_state` as before, and is never sent again by the loop.
- A later attempt may replace the output file an earlier attempt of the same job wrote, only while that file still holds the recorded bytes; the earlier output stays in the artifact store under its sha256.
- A runtime restart between attempts keeps the evidence and sends the queued attempt once.

The stop reasons:

| `stopReason` | Meaning |
| --- | --- |
| `outcome_met` | The last attempt met the contract. |
| `attempts_exhausted` | The attempt limit was reached (on `vibe operation execute`, its one attempt missed the contract). |
| `budget_exhausted` | The next attempt does not fit `maxSpendUsd`, the shared spend limit or the workflow run's budget, or has no price to hold against `maxSpendUsd`. |
| `not_retryable` | The failure would not change by trying again, or the provider may already have billed it. |
| `stalled` | The attempt failed with the same checks and measurements as the one before it. |
| `approval_rejected` | The next attempt waited for approval and was rejected. |

#### Two attempts in a job

The mock clip lasts two seconds unless `duration` says otherwise.
This request leaves `duration` out, so another attempt is not ruled out by the request itself, and the contract allows two:

```sh
RETRY=$(vibe job submit video.generate --state-dir "$STATE" \
  --params '{"provider":"mock","prompt":"a paper boat drifts","image":"frame.png","output":"retry.mp4"}' \
  --outcome '{"requirements":{"durationSeconds":{"min":4,"max":6}},"attempts":{"max":2}}' --wait --json 2>&1 | jq -r .data.job.id)
vibe job inspect "$RETRY" --state-dir "$STATE" --json \
  | jq -c '.data.job | {state, attempts, error: .error.code, stopReason: .outcome.stopReason, evidence: [.outcome.attempts[] | {attempt, compliance: .verdicts.compliance.status, duration: .verdicts.compliance.checks[0].actual, usd: .cost.usd}]}'
```

```json
{"state":"failed","attempts":2,"error":"OUTCOME_UNMET","stopReason":"attempts_exhausted","evidence":[{"attempt":1,"compliance":"failed","duration":"2.000 s","usd":"0.00"},{"attempt":2,"compliance":"failed","duration":"2.000 s","usd":"0.00"}]}
```

The job ends `failed`, so `--wait` exits 1 with `JOB_NOT_COMPLETED` and writes its JSON, the job in `data.job`, to stderr; `2>&1` keeps the id.
`vibe job events "$RETRY" --state-dir "$STATE" --json` shows `outcome_evaluated` after each attempt, `improvement_attempt` when the second was queued, and `improvement_stopped` at the end.
With `"attempts":{"max":3}` the same job stops after two attempts with `stalled`, and with `"duration":2` in its params it stops after one with `not_retryable`.

Over HTTP, the image the clip animates must be in the runtime's reach, so upload it first and name the path the upload returns:

```sh
FRAME=$(curl -s -X POST -H "$AUTH" -H "Content-Type: image/png" --data-binary @frame.png "$URL/v1/artifacts" | jq -r .artifact.path)
VREQ=$(jq -nc --arg image "$FRAME" '{operation: "video.generate", params: {provider: "mock", prompt: "a paper boat drifts", image: $image, output: "retry.mp4"}, outcome: {requirements: {durationSeconds: {min: 4, max: 6}}, attempts: {max: 2}}}')
VJOB=$(curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -d "$VREQ" "$URL/v1/jobs" | jq -r .job.id)
curl -s -N -H "$AUTH" "$URL/v1/jobs/$VJOB/events" > /dev/null      # returns once the job has ended
curl -s -H "$AUTH" "$URL/v1/jobs/$VJOB/receipt" \
  | jq -c '.receipt | {status, submissions: .outcome.submissions, stopReason: .outcome.stopReason, attempts: [.outcome.attempts[] | {attempt, compliance: .verdicts.compliance.status}]}'
```

```json
{"status":"partial","submissions":2,"stopReason":"attempts_exhausted","attempts":[{"attempt":1,"compliance":"failed"},{"attempt":2,"compliance":"failed"}]}
```

### Workflows

`POST /v1/workflows/validate`, `/estimate` and `/execute` take a workflow definition (the format of [the workflow page](./workflows.md)) as JSON, with optional `inputs`, and the run executes in the runtime's orchestrator:

```sh
cat > "$SCRATCH/work/wf.json" <<'EOF'
{"definition":{"version":1,"name":"one-still","steps":[{"id":"still","operation":"image.generate","params":{"provider":"mock","prompt":"a lighthouse","width":640,"height":360,"output":"still.png"}}]}}
EOF
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" --data-binary @"$SCRATCH/work/wf.json" "$URL/v1/workflows/estimate" | jq .estimate.totalUsd
RUN=$(curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" --data-binary @"$SCRATCH/work/wf.json" "$URL/v1/workflows/execute" | jq -r .run.id)
curl -s -H "$AUTH" "$URL/v1/workflows/runs/$RUN" | jq .run.status
```

A workflow's approval steps are approved at the CLI with `vibe workflow approve <runId> --state-dir "$STATE"`; there is no HTTP route for that.

## End to end without a key: an image and a video under outcome contracts

This is the specification's long-term acceptance scenario (its section 43), run on the mock providers and local FFmpeg: no key, no network request, nothing billed.
The same steps run once through the CLI and once through the HTTP API, and `packages/cli/src/commands/outcome-scenario.ffmpeg.test.ts` runs both and checks that their receipts are equal once run-specific fields (ids, timestamps, durations, absolute paths, the runtime id and the submitting surface) are normalized.
It uses the runtime and the variables from [Before you start](#before-you-start).

### Through the CLI

```sh
cd "$SCRATCH/work"

# 1. Discover the operations.
vibe capability list --json | jq -c '[.data.capabilities[].operation]'

# 2. An image with explicit requirements and a maximum budget, routed to a provider by preference, then validated.
PARAMS='{"prompt":"a paper boat on a calm lake at dawn","width":640,"height":360,"output":"scenario/still.png"}'
ROUTING='{"policy":"preference","prefer":["mock"],"maxCostUsd":"0.05"}'
OUTCOME='{"requirements":{"format":"image/png","resolution":{"width":640,"height":360},"aspectRatio":"16:9","artifactCount":1},"attempts":{"max":2},"maxSpendUsd":"0.05"}'
vibe operation validate image.generate --params "$PARAMS" --routing "$ROUTING" --outcome "$OUTCOME" --json \
  | jq -c '{winner: .data.routing.winner.provider, estimate: .data.estimate.usd}'

# 3. Submit it as a durable job; the submitting process exits at once.
IMAGE_JOB=$(vibe job submit image.generate --state-dir "$STATE" --params "$PARAMS" --routing "$ROUTING" --outcome "$OUTCOME" --json | jq -r .data.job.id)

# 4. Any later process reads the result: provider, operation, attempts, cost, artifacts and validation evidence.
until vibe job inspect "$IMAGE_JOB" --state-dir "$STATE" --json | jq -e '.data.job.receipt != null' > /dev/null; do sleep 1; done
vibe job inspect "$IMAGE_JOB" --state-dir "$STATE" --json | jq -c '.data.job.receipt | {status, provider, operation, cost: .accounting.cost,
  outputs: [.outputs[] | {mimeType, width, height, sha256: .hash.value}], verdicts: (.outcome.verdicts | map_values(.status)),
  semantic: .outcome.semantic.status, stopReason: .outcome.stopReason, submissions: .outcome.submissions}'

# 5. The workflow: a still, a video from it checked against duration and format, and a final FFmpeg transcode.
vibe workflow validate "$REPO/docs/examples/workflows/outcome-image-to-video.yaml" --state-dir "$STATE" --json | jq -c .data.plan.groups
vibe run "$REPO/docs/examples/workflows/outcome-image-to-video.yaml" --state-dir "$STATE" --json \
  | jq -c '.data.receipt | {status, steps: [.steps[] | {id, status, receipt: .receipt.status, stopReason: .receipt.outcome.stopReason, sha256: [.artifacts[].sha256]}]}'
```

The image job's receipt is `completed` on provider `mock` with every verdict passed, `stopReason` `outcome_met` after one submission, and a cost of `"0.00"`:

```json
{"status":"completed","provider":"mock","operation":"image.generate","cost":{"status":"confirmed","usd":"0.00","basis":"none"},"outputs":[{"mimeType":"image/png","width":640,"height":360,"sha256":"..."}],"verdicts":{"execution":"passed","integrity":"passed","technical":"passed","compliance":"passed"},"semantic":"not_performed","stopReason":"outcome_met","submissions":1}
```

The workflow run is `completed`: `still` and `clip` each carry a completed receipt with `stopReason` `outcome_met`, and `final` is the transcoded clip.
Its outputs are under `outcome-output/` in the directory you ran it from; run it again from another directory, because steps never overwrite a file.

### Through the HTTP API

```sh
# 1. Discover the operations.
curl -s -H "$AUTH" "$URL/v1/capabilities" | jq -c '[.capabilities[].operation]'

# 2. The same image request, validated and routed.
IREQ='{"operation":"image.generate","params":{"prompt":"a paper boat on a calm lake at dawn","width":640,"height":360,"output":"scenario/still.png"},"routing":{"policy":"preference","prefer":["mock"],"maxCostUsd":"0.05"},"outcome":{"requirements":{"format":"image/png","resolution":{"width":640,"height":360},"aspectRatio":"16:9","artifactCount":1},"attempts":{"max":2},"maxSpendUsd":"0.05"}}'
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -d "$IREQ" "$URL/v1/operations/validate" | jq -c '{winner: .validated.routing.winner.provider}'

# 3. Submitted as a durable job; the curl that submitted it has ended.
IJOB=$(curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -d "$IREQ" "$URL/v1/jobs" | jq -r .job.id)

# 4. A later request reads the result and its evidence.
curl -s -N -H "$AUTH" "$URL/v1/jobs/$IJOB/events" > /dev/null
curl -s -H "$AUTH" "$URL/v1/jobs/$IJOB/receipt" \
  | jq -c '.receipt | {status, provider, verdicts: (.outcome.verdicts | map_values(.status)), stopReason: .outcome.stopReason, sha256: .outputs[0].hash.value}'

# 5. The workflow, as JSON.
cat > "$SCRATCH/work/outcome-wf.json" <<'JSON'
{"definition":{"version":1,"name":"outcome-image-to-video","budget":{"usd":"0.10"},"steps":[
  {"id":"still","operation":"image.generate",
   "params":{"provider":"mock","prompt":"a paper boat drifting on a calm lake at dawn","width":640,"height":360,"output":"outcome-output/still.png"},
   "outcome":{"requirements":{"format":"image/png","resolution":{"width":640,"height":360},"aspectRatio":"16:9"},"maxSpendUsd":"0.05"}},
  {"id":"clip","operation":"video.generate",
   "params":{"provider":"mock","prompt":"a paper boat drifting on a calm lake at dawn","image":"${{ steps.still.output }}","duration":2,"output":"outcome-output/clip.mp4"},
   "outcome":{"requirements":{"format":"video/mp4","durationSeconds":{"min":1.5,"max":2.5},"audio":"absent"},"attempts":{"max":2},"maxSpendUsd":"0.05"}},
  {"id":"final","operation":"media.transcode","params":{"input":"${{ steps.clip.output }}","output":"outcome-output/final.mp4"}}]}}
JSON
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" --data-binary @"$SCRATCH/work/outcome-wf.json" "$URL/v1/workflows/validate" | jq -c '.plan'
RUN=$(curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" --data-binary @"$SCRATCH/work/outcome-wf.json" "$URL/v1/workflows/execute" | jq -r .run.id)
until [ "$(curl -s -H "$AUTH" "$URL/v1/workflows/runs/$RUN" | jq -r .run.status)" != running ]; do sleep 1; done
curl -s -H "$AUTH" "$URL/v1/workflows/runs/$RUN" \
  | jq -c '.run.receipt | {status, steps: [.steps[] | {id, status, receipt: .receipt.status, stopReason: .receipt.outcome.stopReason, sha256: [.artifacts[].sha256]}]}'

# 6. Download the final output by its sha256.
FINAL=$(curl -s -H "$AUTH" "$URL/v1/workflows/runs/$RUN" | jq -r '.run.receipt.steps[] | select(.id == "final") | .artifacts[0].sha256')
curl -s -H "$AUTH" -o "$SCRATCH/work/final.mp4" "$URL/v1/artifacts/$FINAL"
shasum -a 256 "$SCRATCH/work/final.mp4"     # the same hash
```

The JSON definition is the committed YAML example as the API takes it.
The image receipt and the workflow receipt have the same statuses, verdicts and stop reasons as the CLI run, and the HTTP run writes into the runtime's own workspace, not your directory.

## Security

- The API binds `127.0.0.1` by default and needs the token on every route, and the approve route needs the approval token instead.
  `--api-no-auth` is accepted only on a loopback host; anything else is refused before the runtime binds or takes its lock:

  ```sh
  vibe runtime start --state-dir "$SCRATCH/other" --api-host 0.0.0.0 --api-no-auth --json; echo "exit $?"
  ```

  It prints `API_BIND_UNSAFE` and exits 2, and nothing listens.
- The API is plain HTTP.
  If you bind a non-loopback address, put it behind TLS (a reverse proxy) or on a private network or VPN you trust: otherwise the token crosses the network in clear text.
  [Remote operation in the integration guide](./integrations/eikonexus.md#remote-operation) covers the tokens on the runtime host and the client, the bind address, and what a host that is asleep or powered off does to running jobs.
- Files an API caller names (a job's file parameters, a `cwd`, an import `path`) must stay inside the job's workspace, the artifact store (inputs only), or a directory given with `--api-allow-root`, after `..` and symlinks are resolved.
- Remote URLs must be `http` or `https` and reach only public addresses, at every redirect.
- The API serves programs, not web pages: a request with an `Origin` header is refused with 403 `ORIGIN_NOT_ALLOWED`, a JSON body must be sent as `application/json` (415 `UNSUPPORTED_MEDIA_TYPE` otherwise), and on a runtime without a token a `Host` that is not `localhost`, `127.x.x.x` or `[::1]` is refused with 403 `HOST_NOT_ALLOWED`.
  So a page open in your browser cannot submit jobs to the runtime or read its answers, even through DNS rebinding.
- Provider keys and the tokens are replaced with `[REDACTED]` in every response, event stream frame and runtime log line.

These three requests are refused, and nothing is read, fetched, run or stored:

```sh
# A path outside the allowed roots: 403 PATH_NOT_ALLOWED
curl -s -w '\n%{http_code}\n' -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"path":"/etc/hosts"}' "$URL/v1/artifacts/import"
curl -s -w '\n%{http_code}\n' -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"operation":"image.generate","params":{"provider":"mock","prompt":"x","width":64,"height":64,"output":"../../escape.png"}}' "$URL/v1/jobs"

# A private URL (the cloud metadata address): 403 URL_NOT_ALLOWED, no request sent
curl -s -w '\n%{http_code}\n' -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"url":"http://169.254.169.254/latest/meta-data/"}' "$URL/v1/artifacts/import"

# An unsupported schema version: 400 SCHEMA_VERSION_UNSUPPORTED
curl -s -w '\n%{http_code}\n' -H "$AUTH" -H "VibeFrame-Schema-Version: 2" "$URL/v1/capabilities"
```

The version refusal names both versions in its data: `{"requested":"2","supported":["1"]}`.
A body's `schemaVersion` is checked the same way, and a request that states no version is served at version `1`.

## Errors

Every error body is `{"schemaVersion":"1","error":{"code","message","suggestion","retryable","exitCode","data"}}`, with the same `code` and `data` the CLI prints and the MCP tools return.
The HTTP status follows the code:

| Status | Codes |
| --- | --- |
| 400 | `USAGE_ERROR`, `SCHEMA_VERSION_UNSUPPORTED`, workflow validation errors |
| 401 | `RUNTIME_UNAUTHORIZED`, also for the approval token on a route other than approve |
| 402 | `BUDGET_EXCEEDED`, `WORKFLOW_BUDGET_EXCEEDED` |
| 403 | `POLICY_DENIED` (with `data.rule`, including `outcome_max_spend` and `outcome_unknown_cost`), `APPROVAL_NOT_ALLOWED`, `PATH_NOT_ALLOWED`, `URL_NOT_ALLOWED`, `ORIGIN_NOT_ALLOWED`, `HOST_NOT_ALLOWED` |
| 404 | `JOB_NOT_FOUND`, `ARTIFACT_NOT_FOUND`, `RECEIPT_NOT_FOUND`, `ROUTE_NOT_FOUND`, and other `*_NOT_FOUND` codes |
| 405 | `ROUTE_NOT_FOUND` for a known path with another method, with an `Allow` header |
| 409 | `IDEMPOTENCY_CONFLICT`, and a job in a state that does not allow the action |
| 413 | `PAYLOAD_TOO_LARGE` |
| 415 | `UNSUPPORTED_MEDIA_TYPE` |
| 422 | `NO_ELIGIBLE_PROVIDER`, `PROVIDER_NOT_ELIGIBLE` (with the routing decision in `data.routing`) |
| 502 | `REMOTE_FETCH_FAILED` (retryable) |
| 500 | anything else |

ADR 0006 lists every code, and ADR 0008 the routing codes, including `ROUTING_CHANGED`, which ends a routed job whose provider changed between submit and dispatch.
`OUTCOME_UNMET` and `INTEGRITY_FAILED` are not HTTP answers: they are the error of a job and its receipt whose artifact missed its outcome contract or is not whole media (see [Outcome contracts](#outcome-contracts)), read with `GET /v1/jobs/{id}` and its receipt.

## The TypeScript SDK

`packages/sdk` is `@vibeframe/sdk`: a client with no dependencies that uses the platform's `fetch`, for Node 20 or later.
It is not published to npm; use it from this workspace.
Its README (`packages/sdk/README.md`) lists every call.

```ts
import { createClient, VibeFrameApiError } from "@vibeframe/sdk";

const client = createClient({ baseUrl: process.env.VIBEFRAME_RUNTIME_URL!, token: process.env.VIBEFRAME_RUNTIME_TOKEN });
const { job } = await client.jobs.submit({
  operation: "image.generate",
  params: { provider: "mock", prompt: "a paper boat", width: 640, height: 360, output: "boat.png" },
});
const done = await client.jobs.wait(job.id);
const image = await client.artifacts.download(done.artifacts[0].hash.value);
const receipt = await client.receipts.forJob(done.id);
```

`jobs.submit` takes `routing` beside `params`, `operations.validate` and `operations.estimate` return the routing decision as `routing`, jobs and receipts carry it as `routing`, and `runtimeCapabilities()` reads `GET /v1/runtime/capabilities`.
`jobs.submit`, `operations.validate` and `operations.estimate` take `outcome` too; a receipt's `status` may be `partial`, its `outcome` section and a job's `outcome` are typed, and `receiptSucceeded(receipt)` is true only for `completed`.
`jobs.approve(id)` sends the approval token, so a client that approves is created with `approvalToken` as well; without it, the runtime refuses the approval with `APPROVAL_NOT_ALLOWED`.
`jobs.subscribe(id, { lastEventId })` yields a job's events and reconnects a dropped stream from the last seq it yielded, never yielding one twice.
Every refusal is thrown as a `VibeFrameApiError` with `code`, `status`, `message`, `retryable`, `suggestion` and `data`.

### Run the example

`packages/sdk/examples/generate-image.mjs` submits `image.generate` on the mock provider, waits for the job, downloads the image to the file you name, and prints the receipt as JSON.
With the runtime from above still running, from the repository root:

```sh
VIBEFRAME_RUNTIME_URL=$URL VIBEFRAME_RUNTIME_TOKEN=$TOKEN \
  node packages/sdk/examples/generate-image.mjs "$SCRATCH/work/example.png" > "$SCRATCH/work/receipt.json"
jq '{operation, status, sha256: .outputs[0].hash.value}' "$SCRATCH/work/receipt.json"
shasum -a 256 "$SCRATCH/work/example.png"
```

It exits 0, the receipt says `"operation": "image.generate"` and `"status": "completed"`, and the file's sha256 equals the receipt's output hash.
With a wrong token it prints `RUNTIME_UNAUTHORIZED: ...` on stderr and exits 1.

## The CLI against a runtime URL

`vibe job submit`, `inspect`, `list`, `events`, `cancel` and `retry` take `--runtime-url <url>` and `--runtime-token <token>`, or the environment variables `VIBEFRAME_RUNTIME_URL` and `VIBEFRAME_RUNTIME_TOKEN`.
`VIBEFRAME_RUNTIME_TOKEN` is sent only to `VIBEFRAME_RUNTIME_URL`: a URL given with `--runtime-url` gets a token only from `--runtime-token`, so a token set for one runtime never reaches a host a flag names.
They then talk to that runtime over HTTP and read no local state directory or lock file, and their JSON output has the same shape as the local commands, plus `runtimeUrl`:

```sh
export VIBEFRAME_RUNTIME_URL=$URL
export VIBEFRAME_RUNTIME_TOKEN=$TOKEN      # keeps the token out of the process list
vibe job submit image.generate \
  --params '{"provider":"mock","prompt":"from the cli","width":640,"height":360,"output":"cli.png"}' --wait --json | jq '.data.job.state'
vibe job list --json | jq '.data.jobs | length'
vibe job events "$JOB" --json | jq '[.data.events[].seq]'
```

A relative `output` resolves in the runtime's job workspace, not in your directory.
A wrong or missing token exits 1 with `RUNTIME_UNAUTHORIZED`, and a URL where nothing listens is `RUNTIME_NOT_RUNNING`.
`--runtime-url` and `--state-dir` together are a usage error.
Without a URL the commands behave as before.
`vibe job approve` and `vibe job reject` stay local.

### Named runtime profiles

Instead of a URL and a token on every command, define the runtime once in the user config (`config.yaml` under `$VIBEFRAME_CONFIG_HOME`, else `~/.vibeframe`), naming where its token is, never the token:

```yaml
runtimes:
  studio:
    url: http://10.0.0.5:8787
    tokenFile: studio-token            # owner-only (chmod 600), relative to the config directory
  render-box:
    url: http://10.0.0.6:8787
    tokenEnv: RENDER_BOX_RUNTIME_TOKEN
```

Then select it with `--runtime-profile <name>` or `VIBEFRAME_RUNTIME_PROFILE` on the same six commands:

```sh
vibe job list --runtime-profile studio --json
VIBEFRAME_RUNTIME_PROFILE=render-box vibe job inspect "$JOB" --json
```

The profile's token goes only to the profile's URL, and `--runtime-token` and `VIBEFRAME_RUNTIME_TOKEN` are never sent to it.
An unknown profile, a profile with `--runtime-url`, `--state-dir` or `--runtime-token`, and `VIBEFRAME_RUNTIME_PROFILE` together with `VIBEFRAME_RUNTIME_URL` are usage errors that send nothing.
Profiles are read from the user config only, never from a project's config.

`vibe job submit` attaches caller context with `--caller-application`, `--caller-correlation-id` and `--caller-project-ref`, and `vibe job list --correlation-id <id>` filters by it, with a profile, a URL or the local state directory.

## The OpenAPI document

`packages/cli/schemas/api/openapi.json` is the OpenAPI 3.1 document of every route.
It is generated from the runtime's route table with `pnpm gen:openapi`, and a test fails when it differs from the routes the runtime serves.

## Stop the runtime

Press Ctrl-C in its terminal.
Running jobs reach a safe point first, and open event streams end without cancelling anything.

## What was verified

Everything on this page was exercised against the mock provider, the fake provider network used by the tests, and loopback sockets on one machine.
One recorded run used a live provider (Grok): a routed job, a workflow, and the receipt, artifact, job-list and workflow routes read with `curl` ([the live acceptance run](./development/implementation-status.md#live-acceptance-run-2026-12-14)); the SDK has not been used against a live provider, and no runtime on a real remote host ran a paid job.
Routing was exercised with the real image and video adapters on that fake network with placeholder keys, and the local image endpoint against a simulated server on loopback; no real local model server was used.
Outcome contracts were exercised on real files with local FFmpeg and ffprobe, against the mock providers and the fake provider network serving real encoded clips and corrupt bytes; no live provider and no model-backed evaluator were used.
The tests behind each claim are listed in [the M5 section of the implementation status](./development/implementation-status.md#m5-the-http-execution-api-and-sdk), for the caller context, the runtime id and runtime profiles in [its M6 section](./development/implementation-status.md#m6-caller-context-runtime-identity-and-remote-operation), for routing, placement and local resources in [its M7 section](./development/implementation-status.md#m7-routing-placement-and-local-resources), and for outcome contracts and the improvement loop in [its M8 section](./development/implementation-status.md#m8-outcome-contracts-and-bounded-improvement).
