---
type: Reference
title: "Using VibeFrame As The Execution Backend Of Eikonexus"
description: "How a creative application such as Eikonexus drives a VibeFrame runtime over the HTTP execution API: the ownership boundary, the two tokens, discovery, estimate, upload, submission with caller context, correlation and idempotent replay, events and resume, approval and cancel, download, receipts, errors, schema compatibility, and running the runtime on another host. The real application has not been integrated."
tags: [integration, api, runtime, jobs, receipts, remote, eikonexus]
---

# Using VibeFrame As The Execution Backend Of Eikonexus

This page describes how a creative application uses a VibeFrame runtime to generate and transform media, with Eikonexus as the example.
The application keeps its own workspace, projects and users, and asks VibeFrame only to run media operations under a policy and a budget, and to hand back the outputs and receipts.
Everything goes over the versioned HTTP execution API that [the execution API page](../execution-api.md) describes; this page adds what an integration needs on top of it.

**Status.**
The real Eikonexus application has not been integrated with VibeFrame, and nothing here was run against it.
The stand-in for it is the example client in `examples/eikonexus-integration/`, which uses only HTTP and Node built-ins.
Every example below was captured on one machine, with the runtime and the client in separate processes and separate directories, and with the mock provider or simulated providers, so no provider was paid.
The design decisions are in [ADR 0007](../adr/0007-caller-context-runtime-identity-and-remote-profiles.md), and the tests behind each claim are in [the M6 section of the implementation status](../development/implementation-status.md#m6-caller-context-runtime-identity-and-remote-operation).

## Architecture and ownership

```text
 Eikonexus (or another application)                 VibeFrame runtime (vibe runtime start)
 ---------------------------------                  -------------------------------------
 workspace, projects, assets, users, UI    HTTP     capabilities, estimate, policy, budget,
 creative decisions, its own storage     ------->   durable jobs, provider calls, artifact
 holds the API token (and, where a        /v1       store, receipts, take graph
 person approves, the approval token)    <-------   one process per state directory
```

| Concern | Owner |
| --- | --- |
| Projects, scenes, assets, users, permissions, the UI and what to make next | The application |
| Which operation runs, on which provider and model, under which policy and budget, and what it cost | The VibeFrame runtime |
| The input files the application sends, and the outputs it keeps | The application: inputs go up by upload, outputs come back by download |
| The provider keys | The runtime host, in the runtime's environment or config; the application never sees them |
| The record of a run | The receipt, kept by the runtime and copied by the application where it needs it |

The boundary has three rules:

- **VibeFrame keeps no creative state.**
  It has no project, asset or user registry, and no route, quota or budget per application or project.
  The policy and the budget belong to the runtime's state directory, whoever submits.
- **Caller context is opaque.**
  The application may attach `{application, correlationId, externalProjectRef}` to a job.
  The runtime checks only its shape and length, stores it as given, returns it on the job, its events and its receipt, and compares the correlation id by equality when listing.
  It never decides anything from it, and never builds a path, a URL or a provider parameter from it.
- **No shared filesystem.**
  The application and the runtime do not read each other's directories.
  An input reaches the runtime by `POST /v1/artifacts`, and an output reaches the application by `GET /v1/artifacts/{sha256}`.
  The paths the runtime returns are its own, and the application only passes them back, never opens them.

## Authentication

The runtime has two bearer tokens, and they go to different holders.

| Token | Opens | Who holds it |
| --- | --- | --- |
| API token | Every `/v1` route except approve | The application's backend, the CLI of an operator, and any agent or script that submits work |
| Approval token | `POST /v1/jobs/{id}/approve` only | The part of the application where a person approves spend, and nothing else |

- An unattended agent or a batch job gets only the API token.
  It can submit work, but a job the policy holds for approval stays in `waiting_approval` until a person approves it.
- The API token on the approve route is refused with 403 `APPROVAL_NOT_ALLOWED`, and the approval token on any other route with 401 `RUNTIME_UNAUTHORIZED`.
- The runtime reads them from `VIBEFRAME_API_TOKEN` and `VIBEFRAME_API_APPROVAL_TOKEN` when they are set, else from `--api-token-file` and `--api-approval-token-file`, else from `<state-dir>/api-token` and `<state-dir>/api-approval-token`, which it creates owner-only on the first start.
  It refuses to start when the two are equal.
- The runtime id that health and receipts carry (`rt_` and 32 hex digits) is an identifier, not a credential: it opens nothing.
- `--api-no-auth` turns both tokens off, is accepted only on a loopback address, and leaves nothing able to approve over HTTP; an integration should not use it.

## Follow along on one machine

The examples below are real requests and answers, captured on 2026-12-13 at commit `e2be790` on macOS with Node 22 and FFmpeg 8.1.
Your ids, times and hashes will differ, and `<state>` stands for the runtime's state directory, which the answers spell out in full.

From the repository root, after `pnpm install` and `pnpm build`, with FFmpeg on the `PATH` (the mock video provider encodes with it):

```sh
REPO=$PWD
SCRATCH=$(mktemp -d)
STATE=$SCRATCH/state           # the runtime's state directory
CLIENT=$SCRATCH/client         # the application's own directory; the runtime never sees it
mkdir -p "$CLIENT"
vibe() { node "$REPO/packages/cli/dist/index.js" "$@"; }
vibe runtime start --state-dir "$STATE" --api-port 8787 --json
```

Leave it running.
In a second terminal, with the same variables, act as the application:

```sh
URL=http://127.0.0.1:8787
AUTH="Authorization: Bearer $(cat "$STATE/api-token")"
APPROVE="Authorization: Bearer $(cat "$STATE/api-approval-token")"
cd "$CLIENT"
```

Here the client reads the tokens from the runtime's files because both run on one machine.
On another host you copy them into the application's secret store once (see [Remote operation](#remote-operation)).

## Capability discovery

```sh
curl -s -H "$AUTH" "$URL/v1/health"
```

```json
{"schemaVersion":"1","status":"ok","version":"0.117.2","runtimeId":"rt_5a340d462315d71e28f2730944882de1","pid":4526,"stateDir":"<state>","counts":{"waiting_approval":0,"queued":0,"running":0,"submitting":0,"waiting_external":0,"cancel_requested":0,"collecting":0,"unknown_external_state":0,"completed":0,"failed":0,"cancelled":0}}
```

`runtimeId` names this runtime: it stays the same across restarts on the same state directory, differs for another state directory, and is stamped on every job receipt as `runtime.id`.
`vibe runtime status --state-dir "$STATE" --json` reports the same `runtimeId`, also while no runtime is running.

```sh
curl -s -H "$AUTH" "$URL/v1/capabilities" | jq -c '[.capabilities[] | {operation, mode: .executionMode, providers: [.providers[]?.id]}]'
```

```json
[{"operation":"image.generate","mode":"sync","providers":["openai","gemini","grok","mock"]},{"operation":"media.resize","mode":"sync","providers":[]},{"operation":"media.thumbnail","mode":"sync","providers":[]},{"operation":"media.inspect","mode":"sync","providers":[]},{"operation":"media.transcode","mode":"sync","providers":[]},{"operation":"video.generate","mode":"async","providers":["seedance","grok","kling","runway","omni","mock"]}]
```

Each descriptor also carries its parameter schema, input and output media types, location and cost characteristics.
`GET /v1/providers` and `GET /v1/models` list the same providers and models from the other side.
An application should read these at start instead of hardcoding provider or model names.

## Artifact transfer

### Upload an input

The application uploads the bytes; the answer is the artifact's reference, whose `id` is the sha256 of the bytes.

```sh
ffmpeg -loglevel error -f lavfi -i color=c=navy:s=640x360 -frames:v 1 still.png
curl -s -X POST -H "$AUTH" -H "Content-Type: image/png" --data-binary @still.png "$URL/v1/artifacts" | tee upload.json
```

```json
{"schemaVersion":"1","artifact":{"id":"75897099ae0208a08f8ac8d1c976aa28a5f722b72373f48b5ce43ea4e462f57a","sha256":"75897099ae0208a08f8ac8d1c976aa28a5f722b72373f48b5ce43ea4e462f57a","bytes":1503,"mimeType":"image/png","path":"<state>/artifacts/sha256/75/75897099ae0208a08f8ac8d1c976aa28a5f722b72373f48b5ce43ea4e462f57a"}}
```

A job's input parameter names the artifact by that `path`.
The path is the runtime's; the application treats it as an opaque reference and never reads it.
An upload over the runtime's limit is 413 `PAYLOAD_TOO_LARGE` and stores nothing.

### Download an output

Covered after the job runs, in [Download the output](#download-the-output).

## Estimate

```sh
INPUT=$(jq -r .artifact.path upload.json)
REQ=$(jq -nc --arg image "$INPUT" '{operation:"video.generate",params:{provider:"mock",prompt:"the boat drifts to the left",image:$image,duration:2,output:"shot.mp4"}}')
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -d "$REQ" "$URL/v1/operations/estimate"
```

```json
{"schemaVersion":"1","estimate":{"operation":"video.generate","provider":"mock","model":null,"location":"local","executionMode":"sync","estimate":{"status":"estimated","usd":"0.00","basis":"none","source":"mock:mock"},"decision":{"outcome":"allowed","rules":[]},"refusal":null,"routing":{"version":"1","operation":"video.generate","requested":{"provider":"mock","model":null},"policy":"explicit","placement":{"requested":null,"policyLocalOnly":false,"effective":"any"},"candidates":[{"provider":"seedance","model":null,"location":"remote","estimate":null,"eligible":false,"reason":{"code":"not_requested","message":"The request named mock."}},{"provider":"grok","model":null,"location":"remote","estimate":null,"eligible":false,"reason":{"code":"not_requested","message":"The request named mock."}},{"provider":"kling","model":null,"location":"remote","estimate":null,"eligible":false,"reason":{"code":"not_requested","message":"The request named mock."}},{"provider":"runway","model":null,"location":"remote","estimate":null,"eligible":false,"reason":{"code":"not_requested","message":"The request named mock."}},{"provider":"omni","model":null,"location":"remote","estimate":null,"eligible":false,"reason":{"code":"not_requested","message":"The request named mock."}},{"provider":"mock","model":null,"location":"local","estimate":{"status":"estimated","usd":"0.00","basis":"none","source":"mock:mock"},"eligible":true,"reason":{"code":"eligible","message":"Can run the request."}}],"winner":{"provider":"mock","model":null,"location":"local"},"rule":"explicit: the request named mock"}}}
```

`decision.outcome` is what the policy would do with the request: `allowed`, or `approval_required` (see [Approval](#approval-and-cancel)); a request the policy refuses comes back with `refusal` set.
`POST /v1/operations/validate` checks the same request without pricing it.
`routing` says how the provider was chosen: a request that names its provider, as here, runs on it or is refused, and a request that names none may state constraints instead (cheapest, a preference order, local or cloud placement, a maximum cost), as [the execution API page](../execution-api.md#route-by-constraints) describes; the job and its receipt carry the same decision.
Neither creates a job or writes a file, and caller context does not change either answer.

## Submit a job with caller context

```sh
BODY=$(echo "$REQ" | jq -c '. + {caller:{application:"eikonexus",correlationId:"shot-0042",externalProjectRef:"projects/harbor film/scene 3"}}')
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -H "Idempotency-Key: shot-0042-take-1" -d "$BODY" "$URL/v1/jobs"
```

An `output` in a job's params names a file in the job's runtime-owned workspace (`cwd` below), never a path of the application's.
A job may leave it out: the result is then kept only in the artifact store and comes back by download, which is what the [example client](../../examples/eikonexus-integration) does, for a remote provider and for the free `mock` provider alike.

The answer is 201 with the job; this is the start of it, and the rest is the request, history, cost and routing fields of [the execution API page](../execution-api.md):

```json
{"schemaVersion":"1","job":{"id":"job_mxl6pktq_8a556909","operation":"video.generate","request":{"operation":"video.generate","params":{"provider":"mock","prompt":"the boat drifts to the left","image":"<state>/artifacts/sha256/75/75897099ae0208a08f8ac8d1c976aa28a5f722b72373f48b5ce43ea4e462f57a","duration":2,"output":"shot.mp4"},"cwd":"<state>/workspaces/ce681ad5bdb2ac3c69b3460c3b30703d","via":"http"},"provider":"mock","model":null,"state":"queued", ...,"idempotencyKey":"shot-0042-take-1", ...,"correlationId":"shot-0042","caller":{"application":"eikonexus","correlationId":"shot-0042","externalProjectRef":"projects/harbor film/scene 3"}},"replay":false}
```

```sh
JOB=job_mxl6pktq_8a556909      # the id from the answer
curl -s -H "$AUTH" "$URL/v1/jobs/$JOB" | jq '.job | {id, state, correlationId, caller}'
```

```json
{
  "id": "job_mxl6pktq_8a556909",
  "state": "completed",
  "correlationId": "shot-0042",
  "caller": {
    "application": "eikonexus",
    "correlationId": "shot-0042",
    "externalProjectRef": "projects/harbor film/scene 3"
  }
}
```

The caller context rules:

- `caller` is optional, and so is each of its three fields: `application`, `correlationId`, `externalProjectRef`.
- Each field is a non-empty string of at most 256 characters; spaces, non-ASCII text and path-like or URL-like text are kept exactly as sent.
- Anything else is a 400 `USAGE_ERROR`, and no job is created: a `caller` that is not an object, a field that is not a string, is empty or is too long, and a field the runtime does not know.
- The job, every event of the job and its receipt carry `caller` exactly as it was sent; a job submitted without it has none.

The refusals, as answered:

```sh
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -d "$(echo "$BODY" | jq -c '.caller.projectId="p-1"')" "$URL/v1/jobs"
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -d "$(echo "$BODY" | jq -c '.caller.correlationId=42')" "$URL/v1/jobs"
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -d "$(echo "$BODY" | jq -c '.caller="shot-0042"')" "$URL/v1/jobs"
```

```json
{"schemaVersion":"1","error":{"code":"USAGE_ERROR","message":"caller has an unknown field \"projectId\".","suggestion":"Its fields are application, correlationId, externalProjectRef.","retryable":false,"exitCode":2}}
{"schemaVersion":"1","error":{"code":"USAGE_ERROR","message":"caller.correlationId must be a non-empty string of at most 256 characters.","retryable":false,"exitCode":2}}
{"schemaVersion":"1","error":{"code":"USAGE_ERROR","message":"caller must be a JSON object.","suggestion":"Its fields are application, correlationId, externalProjectRef.","retryable":false,"exitCode":2}}
```

### The correlation id alias

The top-level `correlationId` of M5 is an alias of `caller.correlationId`.
Send either one, or the same value in both; different values are a 400:

```sh
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -d "$(echo "$BODY" | jq -c '. + {correlationId:"shot-0043"}')" "$URL/v1/jobs"
```

```json
{"schemaVersion":"1","error":{"code":"USAGE_ERROR","message":"correlationId and caller.correlationId differ; send one of them, or the same value in both.","retryable":false,"exitCode":2}}
```

The job's `correlationId` is the effective one: the top-level value when it was sent, else the caller's.
`caller` itself is never rewritten, so a job submitted the M5 way has a `correlationId` and no `caller`:

```sh
OLD=$(curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"operation":"image.generate","params":{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat.png"},"correlationId":"shot-0042"}' \
  "$URL/v1/jobs" | jq -r .job.id)
curl -s -H "$AUTH" "$URL/v1/jobs/$OLD" | jq -c '{id: .job.id, correlationId: .job.correlationId, hasCaller: (.job | has("caller"))}'
```

```json
{"id":"job_mxl6pzmn_fab282f7","correlationId":"shot-0042","hasCaller":false}
```

### Idempotent replay

The idempotency key (the `Idempotency-Key` header or the body's `idempotencyKey`) names one request.
Sending the same request with the same key returns the first job with 200 and `replay: true`, with the caller context it was first submitted with, whatever caller the replay sends, because caller context is not part of the request:

```sh
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -H "Idempotency-Key: shot-0042-take-1" \
  -d "$(echo "$BODY" | jq -c '.caller.correlationId="shot-9999"')" "$URL/v1/jobs" | jq -c '{replay, id: .job.id, caller: .job.caller}'
```

```json
{"replay":true,"id":"job_mxl6pktq_8a556909","caller":{"application":"eikonexus","correlationId":"shot-0042","externalProjectRef":"projects/harbor film/scene 3"}}
```

The same key with another request (here another prompt) is refused:

```sh
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" -H "Idempotency-Key: shot-0042-take-1" \
  -d "$(echo "$BODY" | jq -c '.params.prompt="another prompt"')" "$URL/v1/jobs"
```

```json
{"schemaVersion":"1","error":{"code":"IDEMPOTENCY_CONFLICT","message":"Idempotency key \"shot-0042-take-1\" already names job job_mxl6pktq_8a556909, which was submitted with a different request.","suggestion":"Use a new key for a different request, or resend the original request to get the same job back.","retryable":false,"exitCode":2,"data":{"jobId":"job_mxl6pktq_8a556909"}}}
```

An application that retries a submit after a timeout should send the same key, so the retry cannot start a second paid job.

### Find jobs by correlation id

`GET /v1/jobs?correlationId=<id>` lists exactly the jobs whose effective correlation id equals the value, compared as plain strings.
It composes with `state`, `limit` and `cursor`, and an unknown value lists nothing:

```sh
curl -s -H "$AUTH" "$URL/v1/jobs?correlationId=shot-0042" | jq -c '{ids: [.jobs[].id], nextCursor}'
curl -s -H "$AUTH" "$URL/v1/jobs?correlationId=shot-0042&limit=1" | jq -c '{ids: [.jobs[].id], nextCursor}'
curl -s -H "$AUTH" "$URL/v1/jobs?correlationId=shot-0042&state=completed" | jq -c '[.jobs[].id]'
curl -s -H "$AUTH" "$URL/v1/jobs?correlationId=no-such-shot" | jq -c '{jobs, nextCursor}'
```

```json
{"ids":["job_mxl6pktq_8a556909","job_mxl6pzmn_fab282f7"],"nextCursor":null}
{"ids":["job_mxl6pktq_8a556909"],"nextCursor":"WyIyMDI2LTEyLTEzVDAxOjQ4OjA3Ljk4MloiLCJqb2JfbXhsNnBrdHFfOGE1NTY5MDkiXQ"}
["job_mxl6pktq_8a556909","job_mxl6pzmn_fab282f7"]
{"jobs":[],"nextCursor":null}
```

Both submission forms are found, which is what lets a new process that knows only the URL, the token and its correlation id find its work again.

## Events and resume

`GET /v1/jobs/{id}/events` streams the job's events as Server-Sent Events; with caller context, every frame carries it:

```sh
curl -s -N -H "$AUTH" "$URL/v1/jobs/$JOB/events"
```

```text
id: 1
event: created
data: {"seq":1,"jobId":"job_mxl6pktq_8a556909","at":"2026-12-13T01:48:07.982Z","type":"created","state":"queued","data":{"operation":"video.generate","attempt":1},"caller":{"application":"eikonexus","correlationId":"shot-0042","externalProjectRef":"projects/harbor film/scene 3"}}

id: 2
event: transition
data: {"seq":2,"jobId":"job_mxl6pktq_8a556909","at":"2026-12-13T01:48:07.989Z","type":"transition","state":"running","data":{"from":"queued","to":"running","attempt":1,"reason":"started"},"caller":{"application":"eikonexus","correlationId":"shot-0042","externalProjectRef":"projects/harbor film/scene 3"}}

id: 3
event: transition
data: {"seq":3,"jobId":"job_mxl6pktq_8a556909","at":"2026-12-13T01:48:08.080Z","type":"transition","state":"completed","data":{"from":"running","to":"completed","attempt":1,"reason":"the operation completed"},"caller":{"application":"eikonexus","correlationId":"shot-0042","externalProjectRef":"projects/harbor film/scene 3"}}
```

The stream ends once the job is `completed`, `failed` or `cancelled`.
To resume after a dropped connection, send the last `id` you received as `Last-Event-ID` (or `?lastEventId=`); the stream starts with the event after it, and the resumed frames carry the caller context too:

```sh
curl -s -N -H "$AUTH" -H "Last-Event-ID: 2" "$URL/v1/jobs/$JOB/events"
curl -s -H "$AUTH" -H "Accept: application/json" "$URL/v1/jobs/$JOB/events?lastEventId=2" | jq -c '[.events[] | {seq, type, state, caller}]'
```

```json
[{"seq":3,"type":"transition","state":"completed","caller":{"application":"eikonexus","correlationId":"shot-0042","externalProjectRef":"projects/harbor film/scene 3"}}]
```

Event ids are store-wide sequence numbers, so one job's ids increase but skip numbers: compare them, never count them.
Closing the stream never cancels the job.
The caller context is attached when an event is served, so it is the same on every frame, the JSON list and a resumed stream.

## Approval and cancel

The mock provider is free and local, so the policy never holds it for approval.
To show approval and a job that keeps running, this section uses the runtime fixture, `packages/cli/src/testing/runtime-fixture.ts`.
It is a test-only entry point, not a product command: it runs a real VibeFrame runtime, but its paid video providers are simulated on a fake provider network inside that process, so no request leaves the machine and nothing is paid, and its simulated video jobs keep running until a gate file exists.

In a third terminal, from the repository root:

```sh
FIX=$(mktemp -d)
echo '{"maxSpendUsd":"100.00","approvalThresholdUsd":"0.01"}' > "$FIX/policy.json"
export VIBEFRAME_API_TOKEN=$(node -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))')
export VIBEFRAME_API_APPROVAL_TOKEN=$(node -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))')
node --import tsx packages/cli/src/testing/runtime-fixture.ts \
  --state-dir "$FIX/state" --policy-file "$FIX/policy.json" --gate-file "$FIX/gate" --api-port 8788
```

The policy holds every job estimated above $0.01 for approval, and the gate file does not exist yet, so the provider keeps the job running.
In the application's terminal, set `FIX`, `FURL=http://127.0.0.1:8788`, `FAUTH="Authorization: Bearer <the API token>"` and `FAPPROVE="Authorization: Bearer <the approval token>"`, upload `still.png` to this runtime as above, and submit a `grok` video with caller context:

```sh
FINPUT=$(curl -s -X POST -H "$FAUTH" -H "Content-Type: image/png" --data-binary @still.png "$FURL/v1/artifacts" | jq -r .artifact.path)
FREQ=$(jq -nc --arg image "$FINPUT" '{operation:"video.generate",params:{provider:"grok",prompt:"the boat drifts to the left",image:$image,duration:5,output:"shot.mp4"},caller:{application:"eikonexus",correlationId:"shot-0050",externalProjectRef:"projects/harbor film/scene 3"}}')
curl -s -X POST -H "$FAUTH" -H "Content-Type: application/json" -d "$(echo "$FREQ" | jq -c 'del(.caller)')" "$FURL/v1/operations/estimate" | jq -c '.estimate | {usd: .estimate.usd, decision}'
curl -s -X POST -H "$FAUTH" -H "Content-Type: application/json" -d "$FREQ" "$FURL/v1/jobs" | jq -c '{id: .job.id, state: .job.state, policy: .job.policy}'
```

```json
{"usd":"0.70","decision":{"outcome":"approval_required","rules":["approval_threshold"]}}
{"id":"job_mxl6qu0p_41ee2b1f","state":"waiting_approval","policy":{"outcome":"approval_required","rules":["approval_threshold"]}}
```

The job waits.
The API token cannot approve it; the approval token can:

```sh
FJOB=job_mxl6qu0p_41ee2b1f
curl -s -X POST -H "$FAUTH" "$FURL/v1/jobs/$FJOB/approve"
curl -s -X POST -H "$FAPPROVE" "$FURL/v1/jobs/$FJOB/approve" | jq -c '{state: .job.state, approvedBy: .job.policy.approvedBy}'
```

```json
{"schemaVersion":"1","error":{"code":"APPROVAL_NOT_ALLOWED","message":"Approving takes the runtime's approval token, not its API token: whoever may submit work must not also clear its spend.","suggestion":"Send Authorization: Bearer <approval token>, from the runtime's api-approval-token file or VIBEFRAME_API_APPROVAL_TOKEN, or approve with: vibe job approve <id>","retryable":false,"exitCode":2,"data":{"route":"/v1/jobs/{id}/approve"}}}
{"state":"submitting","approvedBy":{"via":"http","at":"2026-12-13T01:49:06.581Z"}}
```

The job goes to the simulated provider and stays in `waiting_external` while the gate is closed.

Cancel is `POST /v1/jobs/{id}/cancel`.
A job that has not reached a provider (queued or waiting for approval) is cancelled at once, and its budget reservation is released:

```sh
FJOB2=$(curl -s -X POST -H "$FAUTH" -H "Content-Type: application/json" -d "$(echo "$FREQ" | jq -c '.caller.correlationId="shot-0052"')" "$FURL/v1/jobs" | jq -r .job.id)
curl -s -X POST -H "$FAUTH" "$FURL/v1/jobs/$FJOB2/cancel" | jq -c '{state: .job.state}'
curl -s -H "$FAUTH" "$FURL/v1/jobs/$FJOB2" | jq -c '{state: .job.state, reservation: .job.reservation}'
```

```json
{"state":"cancelled"}
{"state":"cancelled","reservation":{"usd":"0.70","state":"released"}}
```

A job already at a provider is cancelled through the provider's cancel API.
A provider without one cannot stop it: the runtime answers `CANCEL_NOT_CONFIRMED` (HTTP 500, with the job in `data.job`), the job stays `waiting_external`, and its result is still collected and billed.
The simulated `grok` provider is such a provider, as the real one is.

## Leave and come back

A job does not depend on the connection or the process that submitted it.
The application can submit, exit, and collect the result later from a new process that knows only the runtime URL, the API token and its correlation id.

With the `shot-0050` job above still held at the provider, start over in an empty directory, as a fresh process would:

```sh
mkdir "$SCRATCH/client2" && cd "$SCRATCH/client2"
curl -s -H "$FAUTH" "$FURL/v1/jobs?correlationId=shot-0050" | jq -c '[.jobs[] | {id, state, caller}]'
```

```json
[{"id":"job_mxl6qu0p_41ee2b1f","state":"waiting_external","caller":{"application":"eikonexus","correlationId":"shot-0050","externalProjectRef":"projects/harbor film/scene 3"}}]
```

Open the gate (`touch "$FIX/gate"`) and follow the job's events until it ends.
A fresh process would follow from the first event; to keep the output short, this one resumes after event 6:

```sh
curl -s -N -H "$FAUTH" -H "Last-Event-ID: 6" "$FURL/v1/jobs/$FJOB/events" | grep -E '^(id|event):'
```

```text
id: 7
event: transition
id: 8
event: take_recorded
id: 24
event: transition
id: 27
event: take_settled
id: 30
event: transition
id: 31
event: settled
```

```sh
curl -s -H "$FAUTH" "$FURL/v1/jobs/$FJOB/receipt" | jq -c '.receipt | {status, provider, cost, caller, runtime}'
```

```json
{"status":"completed","provider":"grok","cost":{"usd":0.8125,"currency":"USD","basis":"reported","verified":true},"caller":{"application":"eikonexus","correlationId":"shot-0050","externalProjectRef":"projects/harbor film/scene 3"},"runtime":{"id":"rt_919e9b2a229394fbd3350d0027f5f3ac"}}
```

The cost is the charge the simulated provider reported, not the estimate.
The example client's `leave` and `collect` modes do the same with retries and hash checks (see [The example client](#the-example-client)).

## Download the output

Back on the first runtime: an output is downloaded by its sha256, which the job's `artifacts` and the receipt's `outputs` carry.

```sh
SHA=$(curl -s -H "$AUTH" "$URL/v1/jobs/$JOB/receipt" | jq -r '.receipt.outputs[0].hash.value')
curl -s -D - -H "$AUTH" -o shot.mp4 "$URL/v1/artifacts/$SHA"
shasum -a 256 shot.mp4      # sha256sum on Linux
```

```text
HTTP/1.1 200 OK
VibeFrame-Schema-Version: 1
Content-Type: video/mp4
Content-Length: 3175
ETag: "340271125e845dca6f55025d5291b08f07eeed27cd7d991d9f09a6d6b1c11fb1"
Cache-Control: private, max-age=31536000, immutable
...
340271125e845dca6f55025d5291b08f07eeed27cd7d991d9f09a6d6b1c11fb1  shot.mp4
```

The application should hash what it downloads and compare it with the receipt before it uses the file.
An unknown hash is 404 `ARTIFACT_NOT_FOUND`.

## Receipts

Every finished job has a receipt, from `GET /v1/jobs/{id}/receipt` or, by its execution id, `GET /v1/receipts/{executionId}`; both answer `{schemaVersion, jobId, receipt}`.

```sh
curl -s -H "$AUTH" "$URL/v1/jobs/$JOB/receipt" | jq '.receipt | del(.validation, .inputs, .request)'
```

```json
{
  "schemaVersion": "1",
  "executionId": "exec_mxl6pku2_e9430d42",
  "operation": "video.generate",
  "status": "completed",
  "provider": "mock",
  "model": null,
  "outputs": [
    {
      "role": "output",
      "path": "<state>/workspaces/ce681ad5bdb2ac3c69b3460c3b30703d/shot.mp4",
      "hash": {
        "algorithm": "sha256",
        "value": "340271125e845dca6f55025d5291b08f07eeed27cd7d991d9f09a6d6b1c11fb1"
      },
      "bytes": 3175,
      "mediaType": "video",
      "mimeType": "video/mp4",
      "width": 640,
      "height": 360
    }
  ],
  "timing": {
    "startedAt": "2026-12-13T01:48:07.994Z",
    "finishedAt": "2026-12-13T01:48:08.080Z",
    "durationMs": 86
  },
  "cost": {
    "usd": 0,
    "currency": "USD",
    "basis": "none",
    "verified": true
  },
  "jobId": "job_mxl6pktq_8a556909",
  "caller": {
    "application": "eikonexus",
    "correlationId": "shot-0042",
    "externalProjectRef": "projects/harbor film/scene 3"
  },
  "runtime": {
    "id": "rt_5a340d462315d71e28f2730944882de1"
  },
  "accounting": {
    "policy": {
      "outcome": "allowed",
      "rules": []
    },
    "reservation": null,
    "cost": {
      "status": "confirmed",
      "usd": "0.00",
      "basis": "none"
    }
  }
}
```

What an application does with a receipt, in this order:

1. **Check the version.**
   Read `schemaVersion` first, and refuse a major version you do not support (see [Compatibility](#compatibility)).
2. **Check the correlation.**
   `caller.correlationId` is the id you sent, so a receipt fetched later, by another process, or by execution id can be matched to your own record.
3. **Check the runtime.**
   `runtime.id` equals the `runtimeId` of `GET /v1/health` on the runtime that ran the job; a different id means another state directory answered.
4. **Check the output.**
   `outputs[].hash.value` is the sha256 of the bytes you download.
5. **Record the cost and the outcome.**
   `status` is `completed` or `failed`, `cost.usd` and `cost.basis` say what was charged and how it is known (`reported` by the provider, `estimate`, or `none`), `accounting` says what the policy decided and the budget held, and `validation` lists the technical checks.

A failed job also has a receipt, with `status: "failed"` and `error: {code, message}`, the same `caller` and `runtime`, and no usable output.
A real failed receipt is committed as `packages/cli/src/execution/fixtures/receipts/failed.json`: an image the fake OpenAI network answered at the wrong size, refused by technical validation with `VALIDATION_FAILED`.
A job submitted without caller context has a receipt with `runtime` and no `caller`, and a synchronous `vibe operation execute` receipt has neither.

The receipt is the runtime's record; the take graph (`docs/take-graph.md`) holds the spend.
An application that keeps its own copy of the receipt keeps the record even after the runtime host is gone.

## Errors

Every refusal is `{"schemaVersion":"1","error":{"code","message","suggestion","retryable","exitCode","data"}}`, and an application branches on `code` and the HTTP status, never on `message`.

| Status | Code | Retryable | When, and what to do |
| --- | --- | --- | --- |
| 400 | `USAGE_ERROR` | no | A malformed request, invalid params, an invalid `caller`, or two different correlation ids; fix the request. |
| 400 | `SCHEMA_VERSION_UNSUPPORTED` | no | The `VibeFrame-Schema-Version` header or body `schemaVersion` is not `1`; `data` names `requested` and `supported`. |
| 401 | `RUNTIME_UNAUTHORIZED` | no | No token, a wrong token, or the approval token on a route other than approve. |
| 402 | `BUDGET_EXCEEDED` | no | The shared budget cannot hold the estimate; nothing was created. |
| 403 | `POLICY_DENIED` | no | The policy refuses the provider, model or operation; `data.rule` names the rule. |
| 403 | `APPROVAL_NOT_ALLOWED` | no | The approve route got the API token, or the runtime runs without authentication. |
| 403 | `PATH_NOT_ALLOWED`, `URL_NOT_ALLOWED` | no | A file parameter, `cwd` or import names a path or URL the runtime does not allow; upload instead. |
| 403 | `ORIGIN_NOT_ALLOWED`, `HOST_NOT_ALLOWED` | no | The request came from a web page; call the runtime from the application's backend. |
| 404 | `JOB_NOT_FOUND`, `ARTIFACT_NOT_FOUND`, `RECEIPT_NOT_FOUND`, `ROUTE_NOT_FOUND` | no | Unknown id or path; `RECEIPT_NOT_FOUND` also while a job has no receipt yet. |
| 405 | `ROUTE_NOT_FOUND` | no | A known path with another method; the `Allow` header lists the methods. |
| 409 | `IDEMPOTENCY_CONFLICT` | no | The key already names a different request; `data.jobId` is that job. |
| 409 | `JOB_ALREADY_TERMINAL`, `JOB_NOT_CANCELLABLE`, `JOB_NOT_RETRYABLE`, `RETRY_NEEDS_ACKNOWLEDGEMENT`, `JOB_NOT_WAITING_APPROVAL` | no | The job's state does not allow the action; read the job and decide again. |
| 413 | `PAYLOAD_TOO_LARGE` | no | A JSON body over 1 MiB, or an upload over the artifact limit; nothing was stored. |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | no | A JSON body not sent as `application/json`. |
| 500 | `CANCEL_NOT_CONFIRMED` | no | The provider has no cancel API or did not confirm the cancel; the job keeps running and is collected. |
| 502 | `REMOTE_FETCH_FAILED` | yes | An import URL could not be fetched; try again later. |
| 500 | anything else | as stated | An unexpected failure; the server keeps serving. |

`retryable` is the runtime's own flag, and over HTTP only `REMOTE_FETCH_FAILED` sets it.
A refusal never runs anything, so retrying an unchanged request gets the same refusal.
A job that fails while it runs is not an HTTP error: its submit was accepted, and the job ends `failed` with `job.error` and a failed receipt.
`vibe job retry` and `POST /v1/jobs/{id}/retry` run a failed job again.
When the runtime cannot be reached at all there is no HTTP answer: the connection fails (the CLI reports `RUNTIME_NOT_RUNNING` naming the URL, and the example client `RUNTIME_UNREACHABLE`); see [Asleep, powered off, restarted](#asleep-powered-off-restarted).

## Compatibility

- **The version marker.**
  Every response carries `VibeFrame-Schema-Version: 1` and every JSON body `schemaVersion: "1"`.
  A request may send the header to pin the version; any other value is refused with `SCHEMA_VERSION_UNSUPPORTED` before anything runs.
  The `/v1` path prefix names the routes; a change that breaks a route would be served under `/v2` beside it.
- **Additive, optional members within a version.**
  Within schema version `"1"`, a release may add optional members to jobs, events and receipts, as M6 added `caller` and `runtime` to receipts and `caller` to jobs and events, and `runtimeId` to health.
  It does not remove or rename a member, change its type or meaning, or make an optional member required without a new major version.
- **Ignore what you do not know.**
  Within the major version you support, read the members you need and ignore the rest.
- **Which schema to pin.**
  `packages/cli/schemas/execution/receipt.schema.json` declares `additionalProperties: false`, so a strict validator refuses any member its copy of the schema does not list.
  A copy of the schema from before M6 refuses an M6 receipt that carries `caller` or `runtime`.
  An application that validates strictly must validate against the receipt schema of the VibeFrame version its runtime runs, or a later one, and update its copy when the runtime is upgraded; the newer schema still accepts receipts without the new members (`packages/cli/src/execution/fixtures/receipts/pre-m6.json` is one).
  An application that cannot follow upgrades should validate only the members it reads, as the example client does.
- **Refuse an unknown major.**
  A receipt whose `schemaVersion` has a major version you do not support may have renamed or removed members, so refuse it with both versions named instead of reading it on a guess.
  `packages/cli/src/execution/fixtures/receipts/newer-major.json` is such a receipt, and the example's check refuses it:

  ```sh
  node examples/eikonexus-integration/client.mjs check-receipt packages/cli/src/execution/fixtures/receipts/newer-major.json
  ```

  ```text
  RECEIPT_VERSION_UNSUPPORTED: The receipt has schemaVersion "2" (major 2); this client supports schemaVersion "1" (major 1) only and does not read another major.
  ```

- **The OpenAPI document.**
  `packages/cli/schemas/api/openapi.json` describes every route, parameter and component, including `caller`, the `correlationId` list parameter and `runtimeId`, and is generated from the routes the runtime serves.
  `Job` and `JobEvent` in it are open objects, so new optional members do not break a client generated from it.
- **The runtime's own journal.**
  The job store is at schema version 5; a runtime from before M6 refuses to open it and asks for an upgrade, so do not move a state directory back to an older VibeFrame.

## Remote operation

The runtime can run on another machine than the application, for example a workstation with GPUs or a small server that holds the provider keys.
The tests run the runtime and its clients as separate processes on one machine. It was also checked once by hand with the runtime on a second Mac reached over Tailscale, on the mock provider only: authentication and the web page refusal, the two tokens, `vibe job --runtime-url`, caller context and correlation, a client that leaves and another that collects, download by hash and event resume all behaved as on one machine.

### On the runtime host

Set both tokens from the environment (or token files kept owner-only), bind the address of a private network the application can reach, and give no `--api-allow-root` unless callers must name files on that host:

```sh
export VIBEFRAME_API_TOKEN=$(openssl rand -hex 32)
export VIBEFRAME_API_APPROVAL_TOKEN=$(openssl rand -hex 32)
vibe runtime start --api-host 10.0.0.5 --api-port 8787 --json
```

- Each token is at least 16 characters with no whitespace, and the two must differ.
  With the variables set, the runtime writes no token file and the ready line prints neither token.
  Instead of the environment, `--api-token-file <file>` and `--api-approval-token-file <file>` name owner-only files, which the runtime creates when missing.
- Keep the provider keys on this host only, in the runtime's environment or config.
- `--api-no-auth` is refused off loopback with `API_BIND_UNSAFE`, and nothing binds.
- The runtime does not start at boot or login and is not a service; starting it and keeping it running is the operator's job.

### Network: prefer a private network or VPN

- Bind an address on a private network or VPN that only the application's hosts can reach (a WireGuard or Tailscale address, or a private subnet), not `0.0.0.0` and not a public address.
  `--api-host 0.0.0.0` listens on every interface, the public ones included.
- The API is plain HTTP.
  Off loopback the tokens and every request and response cross the network in clear text, so anyone who can read the traffic can take a token.
  VibeFrame does not terminate TLS: put TLS in front of it (a reverse proxy on the runtime host) or carry it inside an encrypted VPN.
  A reverse proxy that keeps the client's `Host` header works with authentication on.
- The approve route still takes only the approval token, so a leaked API token cannot approve spend.

### On the client: the application

The application stores the runtime URL and the API token in its own secret store, and the approval token only where a person approves.
It needs nothing else from the runtime host: no shared directory, no state directory and no provider key.

### On the client: the CLI and runtime profiles

The `vibe job` commands `submit`, `inspect`, `list`, `events`, `cancel` and `retry` reach a remote runtime by a named profile in the user config (`config.yaml` under `$VIBEFRAME_CONFIG_HOME`, else `~/.vibeframe`).
A profile names the runtime's URL and where its token is, never the token:

```yaml
runtimes:
  studio:
    url: http://10.0.0.5:8787
    tokenFile: studio-token            # relative to the config directory; ~/ and absolute paths work too
  render-box:
    url: http://10.0.0.6:8787
    tokenEnv: RENDER_BOX_RUNTIME_TOKEN
```

- `tokenFile` must be a regular file of yours that no one else can read or write (`chmod 600`), holding one token; `tokenEnv` names an environment variable read when the command runs.
  A profile has at most one of them, and a field it does not know (an inline token, for example) is refused.
- Select a profile with `--runtime-profile <name>` or `$VIBEFRAME_RUNTIME_PROFILE`.
  The profile's token is sent only to the profile's URL; `--runtime-token` and `$VIBEFRAME_RUNTIME_TOKEN` are never sent to it.
- Profiles are read from the user config only, never from a project's config, so a checked-out project cannot point your token at a URL of its choosing.
- An unknown profile, a profile combined with `--runtime-url` or `--state-dir` (or with `--runtime-token`), and `$VIBEFRAME_RUNTIME_PROFILE` together with `$VIBEFRAME_RUNTIME_URL` are usage errors that send no request.
- `vibe job submit` attaches caller context with `--caller-application`, `--caller-correlation-id` and `--caller-project-ref`, and `vibe job list --correlation-id <id>` filters by it, over a profile, a URL or the local state directory alike.

Captured on one machine, with `studio` pointing at the first runtime above (`http://127.0.0.1:8787`, token file copied from it with `install -m 600`) and `render-box` at the fixture (`http://127.0.0.1:8788`):

```sh
vibe job submit image.generate --runtime-profile studio \
  --caller-application eikonexus --caller-correlation-id shot-0060 --caller-project-ref "projects/harbor film/scene 4" \
  --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat.png"}' --wait --json \
  | jq -c '{runtimeUrl: .data.runtimeUrl, state: .data.job.state, caller: .data.job.caller}'
vibe job list --runtime-profile studio --correlation-id shot-0060 --json | jq -c '[.data.jobs[] | {id, state, correlationId}]'
RENDER_BOX_RUNTIME_TOKEN=<the fixture's API token> VIBEFRAME_RUNTIME_PROFILE=render-box \
  vibe job list --correlation-id shot-0050 --json | jq -c '{runtimeUrl: .data.runtimeUrl, jobs: [.data.jobs[] | {id, state}]}'
vibe job list --runtime-profile studio --runtime-url http://127.0.0.1:8787 --json 2>&1 | jq -c '{code, exitCode, error}'
```

```json
{"runtimeUrl":"http://127.0.0.1:8787","state":"completed","caller":{"application":"eikonexus","correlationId":"shot-0060","externalProjectRef":"projects/harbor film/scene 4"}}
[{"id":"job_mxl6rxbp_66ca0533","state":"completed","correlationId":"shot-0060"}]
{"runtimeUrl":"http://127.0.0.1:8788","jobs":[{"id":"job_mxl6qu0p_41ee2b1f","state":"completed"}]}
{"code":"USAGE_ERROR","exitCode":2,"error":"--runtime-profile and --runtime-url name different runtimes; give one of them."}
```

`vibe job approve` and `vibe job reject` stay local to the runtime host.

### Moving files to and from a remote runtime

Inputs go up with `POST /v1/artifacts` and outputs come down with `GET /v1/artifacts/{sha256}`, exactly as on one machine; the application never names one of its own paths in a request.
`--api-allow-root` names directories on the runtime host, for callers that share that host's files; a remote application does not need it.
The CLI has no upload or download command; use `curl`, the SDK (`artifacts.upload()`, `artifacts.download()`), or your own HTTP client.

### Asleep, powered off, restarted

A runtime runs nothing while its host is asleep or powered off, or while no runtime process is running:

- Queued jobs do not start, jobs at a provider are not polled, outputs are not downloaded, and every request from a client fails to connect.
- The provider keeps working on jobs it already accepted, and may bill them.
- An open event stream drops; the client reconnects with `Last-Event-ID` once the runtime answers again, and `runtimeId` in health tells it the same runtime came back.

When a host wakes from sleep, the same runtime process carries on, and its next tick polls the jobs that wait at a provider.

When the host was powered off, or the runtime process ended, nothing happens until someone runs `vibe runtime start` again on the same state directory.
On that start the runtime recovers every job before it runs anything (the recovery of [ADR 0003](../adr/0003-durable-jobs-and-local-runtime.md)), and the application finds its jobs in these states:

| State when the runtime stopped | State after the restart |
| --- | --- |
| `waiting_approval`, `queued` | Unchanged: a job waiting for approval still waits, and a queued job starts when a slot is free. |
| `running` on a local operation or the mock provider | `failed` with `RUNTIME_INTERRUPTED`; nothing outside the machine was spent, and a retry runs it again. |
| `running` on a paid remote provider, or `submitting` | `unknown_external_state`: the provider may have accepted and billed the request, so the runtime never resubmits it on its own; a retry needs an explicit acknowledgement. |
| `waiting_external`, `cancel_requested`, `collecting` | Unchanged, with a `recovered` event; polling resumes with the stored provider handle, the job is never submitted twice, and it completes when the provider has the result. |
| `completed`, `failed`, `cancelled`, `unknown_external_state` | Unchanged. |

A provider that expired a result before the runtime came back fails the collect; a retry polls the same provider job again, and fails truthfully if the result is gone.
A graceful stop (Ctrl-C or SIGTERM) lets running jobs reach a safe point first.

## The example client

`examples/eikonexus-integration/` is a small client that does all of the above against a runtime it shares nothing with but HTTP: discover, estimate, upload, submit with caller context, follow events and resume, approve, cancel, download with a hash check, fetch the receipt and match it to its correlation id and the runtime.
It has `run`, `leave`, `collect` and `check-receipt` modes, imports only Node built-ins and its own files, and runs from any directory it is copied to; its README has the commands.
Against the fixture above, `run` prints one line per step and exits 0:

```text
health: runtime rt_919e9b2a229394fbd3350d0027f5f3ac version 0.117.2 is ok
capabilities: video.generate is offered on seedance, grok, kling, runway, omni, mock; asking for grok
estimate: ...: $0.70 (estimated), policy approval_required
upload: reference image 38646e442c1c369208cf258abb5c1597e8a4bfe9adbaa8699f4822e0b74d0f9c (4637 bytes, image/png)
submit: job job_mxl6rrc6_9d1e7337 is waiting_approval, correlation id demo-1
approve: job job_mxl6rrc6_9d1e7337 approved over HTTP, now submitting
resume: the event stream of job job_mxl6rrc6_9d1e7337 ended before the job did; reconnected with Last-Event-ID 36
follow: job job_mxl6rrc6_9d1e7337 ended completed
submit-second: job job_mxl6rrg3_150b4b31 is waiting_approval, correlation id demo-1
cancel: job job_mxl6rrg3_150b4b31 asked to cancel, now cancelled
cancelled: job job_mxl6rrg3_150b4b31 is cancelled
receipt: exec_mxl6rrfe_0ba635e8 for job job_mxl6rrc6_9d1e7337: schemaVersion 1, completed, ..., $0.8125 (reported)
download: <client directory>/job_mxl6rrc6_9d1e7337.mp4 sha256 83e2c3859c7940b6cd7cc2f066fe1289a99b52a2d5e7cec1f27e3cd78af140e9 (26 bytes) matches the receipt's output
correlate: receipt exec_mxl6rrfe_0ba635e8 carries correlation id demo-1 and runtime rt_919e9b2a229394fbd3350d0027f5f3ac
done: job job_mxl6rrc6_9d1e7337 completed and verified; job job_mxl6rrg3_150b4b31 cancelled
```

(The `event:` lines between the steps are left out here, and `...` stands for the provider and model.)
With a wrong token it prints `RUNTIME_UNAUTHORIZED: The runtime refused the request: missing or wrong bearer token.` on stderr and exits 1.

## Stop the runtimes

Press Ctrl-C in each runtime's terminal.

## What was verified

Everything on this page ran on one machine: the runtime and the client were separate processes with separate state and working directories, connected over loopback, on the mock provider or the fixture's simulated providers.
The real Eikonexus application has not been integrated, and this client has not run against a live provider; the API routes it uses for jobs, receipts and artifacts were read once in [a live run on Grok](../development/implementation-status.md#live-acceptance-run-2026-12-14), and a runtime on another host was checked once by hand, on the mock provider only.
The tests behind each claim are in [the M6 section of the implementation status](../development/implementation-status.md#m6-caller-context-runtime-identity-and-remote-operation).
