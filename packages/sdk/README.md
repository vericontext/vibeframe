# @vibeframe/sdk

A typed TypeScript client for the VibeFrame runtime's HTTP execution API (`/v1`).
It has no dependencies and uses the platform's `fetch` and web streams, so it runs on Node 20 or later.
It decides nothing itself: policy, budget, approval and path rules stay in the runtime, and their refusals come back as typed errors.

## Install

The package is not published to npm.
Use it from this workspace: add `"@vibeframe/sdk": "workspace:*"` to a workspace package's dependencies, run `pnpm install`, and build it with `pnpm build`.

## Start a runtime

```bash
vibe runtime start --show-api-token --json
```

The ready line carries `apiUrl` and, with `--show-api-token`, `apiToken`.
Without that flag, the token is in the runtime's `api-token` file in its state directory.
Approving a job takes a second token, kept in the `api-approval-token` file beside it and never printed.

## Connect

```ts
import { createClient } from "@vibeframe/sdk";

const client = createClient({ baseUrl: process.env.VIBEFRAME_RUNTIME_URL!, token: process.env.VIBEFRAME_RUNTIME_TOKEN });
```

`createClient({ baseUrl, token, approvalToken, fetch })` returns a `VibeFrameClient`.
Pass `fetch` to use another implementation than the platform's.
Every request sends `Authorization: Bearer <token>` and `VibeFrame-Schema-Version: 1`, except `jobs.approve`, which sends `approvalToken`.
The runtime approves only with the approval token, which opens no other route, so give `approvalToken` only to a client a person drives: whoever holds it can clear a job's spend.

## Calls

Discovery and checks:

- `client.capabilities.list()` returns every operation's capability descriptor.
- `client.providers.list()` and `client.models.list()` return the providers and catalog models the capabilities name.
- `client.operations.validate(request)` runs every check a submission would run, without running anything.
- `client.operations.estimate(request)` returns what a request would cost and what the policy would decide.
- `client.health()` returns the runtime's version, `runtimeId`, pid, state directory and job counts.
  `runtimeId` is the runtime's stable id (the same after a restart on the same state directory), which receipts carry as `runtime.id`; it is an identifier, not a credential.

Jobs:

- `client.jobs.submit({ operation, params, idempotencyKey?, correlationId?, caller? })` returns `{ job, replay }`.
  The same idempotency key with the same request returns the same job with `replay: true`, with the caller context it was first submitted with.
- `client.jobs.get(id)` returns one job.
- `client.jobs.list({ limit?, cursor?, state?, correlationId? })` returns `{ jobs, nextCursor }`; pass `nextCursor` back as `cursor` until it is `null`.
  `correlationId` keeps only the jobs whose correlation id equals it exactly, and composes with `state` and the paging.
- `client.jobs.wait(id, { timeoutMs?, signal? })` resolves with the job once it is completed, failed or cancelled.
  It follows the job's event stream and reads the job again when the stream cannot be kept open.
- `client.jobs.subscribe(id, { lastEventId?, signal? })` is an async iterable of the job's events, which ends once the job is terminal.
  When the stream drops early, it reconnects with the last seq it yielded, a bounded number of times with a short backoff, and never yields a seq twice.
- `client.jobs.cancel(id)`, `client.jobs.retry(id)` and `client.jobs.approve(id)` return the job after the action.
  Without `approvalToken`, `approve` is refused with `APPROVAL_NOT_ALLOWED` and the job keeps waiting.

Artifacts and receipts:

- `client.artifacts.upload(body, { mimeType? })` streams a `ReadableStream`, `Blob` or `Uint8Array` into the runtime's artifact store and returns its reference, whose `id` is the sha256 of the bytes.
- `client.artifacts.download(id)` returns `{ body, bytes, mimeType, response }`, where `body` is the response's byte stream; a job's output downloads by its `hash.value`.
- `client.receipts.get(executionId)` and `client.receipts.forJob(jobId)` return a receipt.

```ts
const { job } = await client.jobs.submit({
  operation: "image.generate",
  params: { provider: "mock", prompt: "a paper boat", width: 640, height: 360, output: "boat.png" },
});
const done = await client.jobs.wait(job.id);
const image = await client.artifacts.download(done.artifacts[0].hash.value);
const receipt = await client.receipts.forJob(done.id);
```

## Caller context

`caller` is your application's own context for a job: `{ application?, correlationId?, externalProjectRef? }`, each a non-empty string of at most 256 characters.
The runtime checks only its shape and length, stores it as given, and returns it on the job, on every event of the job (`event.caller`) and on its receipt (`receipt.caller`).
It never decides anything from it and never builds a path, a URL or a provider parameter from it.
A `caller` with another field, a value that is not a string, or a value that is too long is refused with a 400 and no job is created.

The top-level `correlationId` is an alias of `caller.correlationId`: send one of them, or the same value in both (different values are a 400).
The job's `correlationId` is the effective one, and `jobs.list({ correlationId })` filters on it, so a process that knows only the runtime URL, the token and its correlation id can find its jobs again.

A job's receipt also carries `runtime: { id }`, the `runtimeId` of the runtime that ran it.

```ts
const caller = { application: "my-app", correlationId: "shot-12", externalProjectRef: "project-7" };
const { job } = await client.jobs.submit({ operation: "image.generate", params, caller });

// Later, possibly from another process:
const { jobs } = await client.jobs.list({ correlationId: "shot-12" });
const done = await client.jobs.wait(jobs[0].id);
const receipt = await client.receipts.forJob(done.id);
// receipt.caller deep-equals caller; receipt.runtime.id equals (await client.health()).runtimeId
```

## Errors

Every non-2xx answer is thrown as a `VibeFrameApiError`.
It carries `code`, `message`, `status` (the HTTP status), `retryable`, `suggestion` and `data`.
The codes are the ones the CLI and the MCP tools use, for example `RUNTIME_UNAUTHORIZED` (401), `POLICY_DENIED` with `data.rule` (403), `BUDGET_EXCEEDED` (402) and `JOB_NOT_FOUND` (404).
An error body that is not the structured shape still yields a `VibeFrameApiError` with the status and the code `HTTP_ERROR`.
Failures the client detects itself have status 0: `TIMEOUT` from `jobs.wait`, `STREAM_INTERRUPTED` from `jobs.subscribe`, and `INVALID_RESPONSE`.

```ts
import { VibeFrameApiError } from "@vibeframe/sdk";

try {
  await client.jobs.submit({ operation: "image.generate", params });
} catch (error) {
  if (error instanceof VibeFrameApiError && error.code === "POLICY_DENIED") console.error(error.data?.rule);
  else throw error;
}
```

## Example

`examples/generate-image.mjs` submits `image.generate` on the mock provider, waits for it, downloads the image to a file and prints the receipt as JSON.
It runs against a runtime you started, with no provider key and no network access.

From the repository root:

```bash
pnpm build
node packages/cli/dist/index.js runtime start --state-dir "$(mktemp -d)" --show-api-token --json
# in another terminal, with apiUrl and apiToken from the ready line:
cd packages/sdk
VIBEFRAME_RUNTIME_URL=<apiUrl> VIBEFRAME_RUNTIME_TOKEN=<apiToken> node examples/generate-image.mjs out.png
```

On a failure it prints the error code and message on stderr and exits 1.

## Tests

`pnpm -F @vibeframe/sdk test` runs the client against real runtime processes: `vibe runtime start` from the built CLI, and the CLI's runtime fixture on the fake provider network for jobs held open.
No test stubs the server or calls a paid provider.
