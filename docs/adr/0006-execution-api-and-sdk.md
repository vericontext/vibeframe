---
type: Decision
title: "ADR 0006: The HTTP Execution API And The TypeScript SDK"
description: "How the VibeFrame runtime serves a versioned, token-authenticated HTTP API next to its loopback transport, as built in M5: node:http inside the runtime process, the auth and bind model, approval over HTTP, Server-Sent Events with resume, schema versioning, allowed roots and the job workspace, SSRF rules, secret redaction, store schema 4, and the dependency-free SDK package."
tags: [adr, architecture, api, sdk, runtime, security]
---

# ADR 0006: The HTTP Execution API And The TypeScript SDK

- Status: Accepted
- Date: 2026-12-13
- Scope: the HTTP execution API as built in M5 (`packages/cli/src/api/`, the API options of `vibe runtime start`, the `--runtime-url` and `--runtime-token` options of the `vibe job` commands, the `http` job origin, the correlation id and store schema 4 in `jobs/store.ts`, the source redaction in `packages/ai-providers/src/shared/http.ts`, the redactor in `packages/cli/src/utils/redact.ts`, the committed OpenAPI document `packages/cli/schemas/api/openapi.json`, and the SDK package `packages/sdk`)

## Context

[ADR 0003](./0003-durable-jobs-and-local-runtime.md) made execution requests durable jobs run by one runtime process per state directory.
[ADR 0004](./0004-policies-and-budget-accounting.md) put the policy and the shared budget in that runtime, and [ADR 0005](./0005-declarative-workflows.md) added workflow runs driven by it.
Until M5 the runtime had two kinds of callers, the CLI and the MCP tools, and both reach it through the newline-delimited JSON transport on loopback, with a token they read from the owner-only lock file.
That transport needs the caller to share the machine and the state directory with the runtime.

An application that wants to generate media through VibeFrame without shelling out to the CLI needs another way in: a documented, versioned protocol it can speak from its own process, with typed errors, event streaming, artifact transfer and receipts.
M5 adds that protocol as an HTTP API served by the runtime itself, and a small TypeScript SDK on top of it.
This ADR records the decisions made while building it.
It describes the code at commit `bd5b091` and later, not a plan.
[ADR 0001](./0001-typescript-core.md) still holds: the API is TypeScript inside `packages/cli`, and M5 adds no runtime dependency.

## Layout

- `packages/cli/src/api/routes.ts` is the route table: every `/v1` route with its method, path, OpenAPI description and handler, in one list.
- `api/server.ts` is the `node:http` server: authentication, dispatch from the route table, the schema version check, JSON body limits, and error answers.
- `api/config.ts` checks the bind and auth options and resolves the token, `api/errors.ts` maps structured errors to HTTP statuses, `api/pagination.ts` pages the job list, `api/sse.ts` streams job events, and `api/ssrf.ts` guards remote artifact URLs.
- `api/openapi.ts` renders the OpenAPI document from the route table, and `pnpm gen:openapi` writes it to `packages/cli/schemas/api/openapi.json`.
- `api/client.ts` is the CLI's own small HTTP client for `--runtime-url`.
- `packages/cli/src/utils/redact.ts` is the runtime's redactor.
- `packages/sdk` is `@vibeframe/sdk`: `src/client.ts`, `src/types.ts`, `src/errors.ts`, `src/sse.ts`, and the example `examples/generate-image.mjs`.

## Decisions

### Transport: `node:http` inside the runtime process

The API is served by `startApiServer` in `api/server.ts`, started by `startRuntime` in the same process as the job engine, the store and the workflow orchestrator.
It calls them directly, so an HTTP request reaches exactly the code a CLI or MCP request reaches, with no second process, no second store writer and no copy of the engine.

The server is Node's own `node:http`, with no framework and no new dependency:

- The CLI ships as one esbuild bundle, and the MCP server bundles the CLI's modules too.
  A framework would be a new runtime dependency in both bundles for routing that fits in one table and one regular expression per route.
- ADR 0001 keeps the core in one TypeScript package with no native code, and ADR 0003 chose the journal store over SQLite partly to keep the install free of new dependencies.
  The same reasoning holds here.
- `node:http`, `node:https`, `node:net` (`BlockList`), `node:dns` and `node:crypto` cover everything the API needs: streaming bodies, SSE, the SSRF guard, and constant-time token comparison.

The newline-delimited JSON transport of ADR 0003 stays as it is, next to the API.
The lock liveness probe, `vibe job` without a URL, `vibe workflow` and every MCP tool keep using it, with their behavior and tests unchanged.
Moving them onto HTTP would have changed how every existing client finds and trusts the runtime, for no gain to them, and the M5 scope excludes it.
The loopback protocol still accepts only `cli` and `mcp` as origins: an `http` job comes only through the API.

Handlers contain no execution logic.
They parse and check the request's shape, then call `listCapabilities`, `validateOperation`, `estimateOperation`, `engine.submit`, `engine.cancel`, `engine.retry`, `engine.approve`, the store's reads, `validateWorkflow`, `validateSteps`, `estimateWorkflow`, `orchestrator.start` and `putArtifact`.
They import no provider adapter, never call `evaluatePolicy`, reserve or settle nothing and move no job state.
A refusal is the engine's or the contract's, passed through as it is, so policy and budget are enforced in one place for every surface.

### Auth and bind

Every `/v1` route, `GET /v1/health` included, requires `Authorization: Bearer <token>`.
The server checks it with the runtime's `tokensEqual` (both sides hashed with sha256, then `timingSafeEqual`) before routing, so a request without the token learns nothing, not even which paths exist.
A missing or wrong token is HTTP 401 with the existing `RUNTIME_UNAUTHORIZED` code and a `WWW-Authenticate: Bearer realm="vibeframe"` header, and it never reaches a handler.

The token comes from, in order:

1. `VIBEFRAME_API_TOKEN` in the runtime's environment;
2. the file named by `--api-token-file <file>`;
3. `<stateDir>/api-token`.

A token file that does not exist is created with 32 random bytes in hex, owner-only (0600), and reused on every later start, so a client configured once keeps working across restarts.
A token file that is not a regular file, belongs to another user, or is readable or writable by others is refused, and the runtime does not start.
A token shorter than 16 characters or holding whitespace is refused.
The ready line of `vibe runtime start` carries `apiUrl` and `apiTokenFile`, and the token itself only with `--show-api-token`.

The API binds `--api-host`, default `127.0.0.1`, on `--api-port`, default `0`, an ephemeral port, so concurrent runtimes and the existing tests never collide.
The lock file records `{api: {host, port}}` beside the loopback endpoint, and `vibe runtime status` reports `apiUrl`.

`--api-no-auth` turns authentication off, and is accepted only on a loopback host (`localhost`, `127.0.0.0/8`, `::1`, or the IPv4-mapped form of a `127.0.0.0/8` address).
A non-loopback `--api-host` with `--api-no-auth` is refused with `API_BIND_UNSAFE` by `checkApiOptions`, before the runtime takes its lock or binds anything, so `vibe runtime start` exits non-zero with nothing listening and no lock left behind.

The API speaks plain HTTP.
On a loopback bind that is the same exposure as the loopback transport: any local user can connect, and the token is what keeps them out.
On a non-loopback bind the token and every request and response cross the network in clear text, and anyone who can read that traffic can take the token.
VibeFrame does not terminate TLS; an operator who binds a non-loopback address must put the API behind TLS (a reverse proxy) or on a private network they trust.

### Requests from a web page

A page open in the user's browser can send requests to `127.0.0.1`, and on a runtime started with `--api-no-auth` nothing else would stop it.
A cross-site `POST` with a `text/plain` or form body needs no CORS preflight, and DNS rebinding (a name the page controls that resolves to `127.0.0.1`) lets the page read the answers too.
The API serves programs, not pages, so the server refuses those shapes before authentication, in this order:

1. Any request that carries an `Origin` header is refused with 403 `ORIGIN_NOT_ALLOWED`.
   Browsers send `Origin` on every cross-origin request except a plain `GET`, and the runtime answers no CORS preflight; Node's `fetch`, the SDK and the CLI send none.
2. On a runtime without authentication, a `Host` header whose name is not a loopback name (`localhost`, `127.0.0.0/8`, `[::1]`) is refused with 403 `HOST_NOT_ALLOWED`, which stops DNS rebinding.
   With authentication on, a rebound page has no token, so the `Host` is not checked, and a reverse proxy that keeps the client's `Host` still works.
3. A non-empty body on a route that takes JSON must be sent as `application/json` (parameters such as `charset` allowed), or it is refused with 415 `UNSUPPORTED_MEDIA_TYPE`, so a form or `text/plain` post is refused even from a browser that sends no `Origin`.

None of these refusals reaches a handler, so none runs or stores anything.
A browser client is not supported: a page reaches the runtime only through a server of its own.

### Approval over HTTP

ADR 0004 said only the user at the CLI approves, and the engine refused every approval whose `via` was not `cli`.
An application such as a creative app needs an approve button its user presses, so M5 lets an approval arrive over HTTP, and the engine accepts `cli` and `http` and still refuses `mcp` with `APPROVAL_NOT_ALLOWED`, leaving the job waiting with nothing sent.

The approve route takes a credential of its own, the approval token, so whoever may submit work is not by that alone able to clear its spend:

- The approval token comes from `VIBEFRAME_API_APPROVAL_TOKEN`, else the file named by `--api-approval-token-file`, else `<stateDir>/api-approval-token`, made, checked and reused like the API token (32 random bytes, owner-only, refused when other users can read it).
- `POST /v1/jobs/{id}/approve` takes only the approval token.
  The API token there is 403 `APPROVAL_NOT_ALLOWED`, and the job keeps waiting.
- The approval token opens no other route: sent anywhere else it is 401 `RUNTIME_UNAUTHORIZED`, so its holder can approve what someone else submitted and do nothing more.
- The runtime refuses to start when the two tokens are equal.
- With `--api-no-auth` there is no approval token, and the approve route refuses everyone with `APPROVAL_NOT_ALLOWED`: anything on the machine could otherwise approve its own spend.
- The ready line names the approval token's file (`apiApprovalTokenFile`) and never the token, `--show-api-token` included.
- The redactor holds the approval token as it holds the API token.
- The SDK sends it only from `jobs.approve`, when the client was created with `approvalToken`.

An operator hands an agent or an automated client the API token, and keeps the approval token with the person or the interface that approves.
An approval over HTTP is recorded as such: the decision's `approvedBy.via` is `http`, so a receipt shows which surface cleared the threshold.

The boundary is the token file, not the process.
An agent that runs as the same user can read `<stateDir>/api-approval-token`, as it can run `vibe job approve` in a shell; ADR 0004 names the same limit for the CLI.
No MCP tool approves, and MCP receives neither token.

Workflow approval is unchanged: `orchestrator.approve` still accepts only `cli`, and there is no HTTP route that approves or rejects a workflow run.
A run started over HTTP that waits for approval is approved with `vibe workflow approve` on the runtime's state directory.

### Server-Sent Events and resume

`GET /v1/jobs/{id}/events` streams the job's events as Server-Sent Events.
Each frame is one committed job event: `id: <seq>`, `event: <type>`, and `data:` the `JobEvent` as JSON.

- **The id is the store's sequence number.**
  `seq` is store-wide and strictly increasing, so the ids one job's stream carries are increasing but not consecutive: other jobs' events take the numbers in between.
  A client must compare ids, never count them.
- **Resume.**
  A client that lost the stream reconnects with the last id it saw, in the `Last-Event-ID` header or the `lastEventId` query parameter, and gets exactly the events after it.
  A value that is not a non-negative integer is a 400 `USAGE_ERROR`.
- **Subscribe, then replay.**
  The store gained `subscribe`, an in-process listener called right after each commit with the events it wrote.
  The stream subscribes first and replays the stored events after the resume id in the same synchronous block, so no commit can fall between them, and it writes an event only when its seq is above the last one written, so nothing is sent twice.
  A read-only store commits nothing and never calls a listener, which is why only the runtime, the single writer, serves streams.
- **The end of a stream.**
  The stream ends once the job is completed, failed or cancelled: after the event that reached that state, or right away when the job already was, in both cases after one more read of the store on the next turn of the event loop, so events committed in the same tick still go out.
  `waiting_approval` and `unknown_external_state` are not ending states, so a stream on such a job stays open.
  A comment line is sent every 15 seconds to keep idle connections open.
- **A disconnect never cancels.**
  A client that goes away only stops its own stream; nothing calls the engine, and the job goes on.
  When the runtime stops, open streams are ended and the jobs are left as they are.
- **The list once.**
  With `Accept: application/json`, the same route returns the events after the resume id as one JSON list instead of a stream.

Streams exist for single jobs only; there is no stream for a workflow run or for all jobs.

### Schema versioning

There are two version markers, and they mean different things.

- **The `/v1` path prefix** names the shape of the HTTP surface: its routes, methods and status codes.
  A change that breaks a route would be served under `/v2` beside `/v1`.
- **The schema version**, `CONTRACT_VERSION` (`"1"`), names the shape of what crosses it: requests, jobs, receipts and errors, the same version the execution contract's JSON Schemas carry.

A request may state the schema version in the `VibeFrame-Schema-Version` header, in its JSON body's `schemaVersion`, or both.
Any value other than `CONTRACT_VERSION` is refused with 400 `SCHEMA_VERSION_UNSUPPORTED`, whose `data` is `{requested, supported: ["1"]}`, before the handler runs, so nothing is executed or stored.
A request that states no version is served at the current one.
Every response carries the version in the `VibeFrame-Schema-Version` header, and every JSON body carries it in `schemaVersion`.

### Allowed roots and the job workspace

An HTTP caller may be on another machine, so it gets the bounds of an agent, and stricter ones: no path it names is trusted because the runtime can reach it.
A local path, for this purpose, is anything a client names that is outside the runtime's own storage: a job's file parameter, a request's `cwd`, and the `path` of an artifact import.

- **The job workspace.**
  An HTTP job runs in a runtime-owned workspace, `<stateDir>/workspaces/<id>`.
  The id is the first 32 hex characters of the sha256 of the idempotency key when there is one, so a replay names the same request, and random otherwise.
  The workspace is not created at submit, only when a job writes into it.
  A relative output lands there.
- **Allowed roots.**
  `--api-allow-root <dir>` (repeatable) names directories an HTTP caller may also read from and write to.
  Each must exist when the runtime starts, and is kept by its real path.
  A root that holds the state directory, lies inside it, or holds either token file is refused at start with `USAGE_ERROR`, before anything binds: through it a caller could import the approval token, the API token or the journal as an artifact and download it.
  A request may name a `cwd` only inside an allowed root.
- **The artifact store**, for inputs only: a job may read an uploaded or imported artifact by the `path` the upload returned, but never write into the store.

A path is checked after `..` is resolved and symlinks are followed (`staysInside` in `utils/path-confine.ts`), before anything is read or written.
A path outside every root is refused with 403 `PATH_NOT_ALLOWED`, naming the parameter and the path; no job is created, and a missing input outside the roots is `PATH_NOT_ALLOWED`, not `NOT_FOUND`, so the answer does not reveal whether the file exists.
The check runs at submit through `resolveFileParam` in the contract, again at dispatch, and again when the engine delivers the output: the write goes through the checked real path and is confirmed after it lands, confined to the root that allowed it, as ADR 0003 describes for MCP.
An artifact import by path is checked when the request arrives and again right before the file is opened, which it opens with `O_NOFOLLOW`.
With no allowed root, an HTTP caller can still use its workspace and the artifact store, and every import by path is refused.

A workflow started over HTTP keeps the bounds of ADR 0005: its working directory (the workspace, or a `cwd` inside an allowed root) and the artifact store.

An HTTP job's provider key is resolved for its working directory, as for every job in ADR 0003.
The workspace is inside the state directory, so that is the user config or the runtime's environment unless the operator put a project config there.

### SSRF rules and the pinned connection

`POST /v1/artifacts/import` with `{url}` fetches a remote file into the artifact store through the guard in `api/ssrf.ts`:

- Only `http:` and `https:` are allowed; `file:`, `ftp:`, `data:` and every other scheme is refused.
- The URL is parsed with WHATWG `URL`, which already turns decimal, hex, octal and short IPv4 forms into dotted quads.
- `localhost` and any `.localhost` name are refused without a lookup.
- The host is resolved once, through an injectable resolver (default `dns.promises.lookup` with every address), and the URL is refused when any address is not public: loopback (`127.0.0.0/8`, `::1`), link-local (`169.254.0.0/16`, `fe80::/10`), private (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), carrier-grade NAT (`100.64.0.0/10`), unique-local (`fc00::/7`), unspecified (`0.0.0.0/8`, `::`), multicast and reserved, the IETF protocol block (`192.0.0.0/24`), benchmarking (`198.18.0.0/15`), documentation (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `2001:db8::/32`), discard-only (`100::/64`), and IPv6 addresses that embed one of those IPv4 addresses (IPv4-mapped, IPv4-compatible, NAT64 `64:ff9b::/96`).
  The IPv6 tunnels and translations whose relay the guard cannot see past are refused whole, whatever address they carry: 6to4 (`2002::/16`), Teredo (`2001::/32`) and local-use NAT64 (`64:ff9b:1::/48`).
  An IP literal is checked without a lookup.
- The connection goes to the address that was checked, not to a second lookup of the name: `node:http` or `node:https` gets a `lookup` pinned to it, while the `Host` header and the TLS server name stay the URL's host.
  So a name that resolves to a public address at the check and a private one a moment later (DNS rebinding) cannot move the connection.
- Redirects are followed by hand, at most five, and every hop is checked from the start, so a public URL that redirects to a private address is refused after the one request to the public host.
- Nothing of the caller's is forwarded: no credentials (userinfo in the URL included, which is also left out of every message), no headers, no cookies.
- The body is streamed into `putArtifact` with the upload size limit; a declared size over it is refused before reading.

A refused URL is 403 `URL_NOT_ALLOWED` with a `reason` (`scheme`, `private-address`, `loopback-name` or `invalid-url`) and the refused address, and no request is sent to it.
A name that does not resolve, a non-2xx answer, too many redirects or a body that fails to arrive is 502 `REMOTE_FETCH_FAILED`, the only retryable API error.

### Redaction

Provider keys must not leave the runtime through the API, its log or its records.
There are two layers.

- **At the source.**
  `providerRequest` in `packages/ai-providers/src/shared/http.ts` collects the credential values of the request it sends (the `Authorization` value with and without its scheme, every header whose name says key, token, secret, signature or password, such query parameters, and URL userinfo, raw and URL-encoded) and strips them from the error message and code it builds, even when the provider echoes the key back.
  So a job's error, its events and its receipt never hold the key to begin with.
- **The backstop.**
  The runtime builds one redactor (`createRedactor(collectSecrets(...))` in `utils/redact.ts`) over the values of every provider key environment variable the key registry declares, aliases included, plus the API token and the loopback token.
  Every runtime log line, every JSON response body, every SSE frame and every response header value passes through it, and each secret is replaced in its raw, JSON-escaped, URL-encoded, base64 and base64url forms with `[REDACTED]`.
  Values shorter than 8 characters are left alone, since replacing them would mangle ordinary text.
  Artifact bytes are never redacted.

Known limits:

- The backstop matches whole secrets in the listed forms only.
  A key split across two values, hex-encoded, hashed, or base64-encoded at an offset inside a longer base64 string is not recognized.
- The backstop knows the keys in the runtime's environment.
  A key the runtime reads from a config file or a `.env` file for a job's workspace is covered only by the source defense.
- The source defense covers requests made through `providerRequest`.
  A provider client that makes its own HTTP requests instead of going through `providerRequest` is covered only by the backstop, and only for keys in the environment.
- A key a client puts into its own request is redacted from what the API sends back, but it is stored in the journal as the client sent it.

### Idempotency and correlation

`POST /v1/jobs` takes an idempotency key in the `Idempotency-Key` header or the body's `idempotencyKey` (both at once must agree), with the semantics of ADR 0003: the same key and request return the existing job (200, `replay: true`), and the same key with another request is 409 `IDEMPOTENCY_CONFLICT`.
A new job is 201.
The body's `correlationId` is the caller's own reference: it is kept on the job and returned by job get and job list, and it is not part of the request hash, so it does not change what counts as the same request.
A replay returns the existing job as it is, with its original correlation id.

### Store schema 4

`STORE_SCHEMA_VERSION` is 4.
The `from: 3` migration is the identity: a version 3 journal holds only `cli` and `mcp` jobs, none with a correlation id, so its ops stay as they are and the journal is rewritten at version 4 on open.
What version 4 adds is the `http` value of `JobVia` and the optional job field `correlationId`.
The take format gained the `http` value of `TakeVia` (the command it records for an HTTP job is `POST /v1/jobs`), and the execution receipt schema's `approvedBy.via` gained `http`; both stay at version `"1"`, since the change only adds a value, but a consumer that validates against the old enum strictly refuses a receipt approved over HTTP.

### Artifact transfer

`POST /v1/artifacts` takes the raw request body and pipes it into `putArtifact`, which hashes it while it writes to a temporary file and renames it to its sha256 path.
The body is never held whole: a declared `Content-Length` over the limit is refused with 413 before reading, and an undeclared body is cut off when it passes the limit, also with 413 and nothing stored.
The answer is the artifact reference, whose `id` is the sha256 of the bytes.
`GET /v1/artifacts/{sha256}` streams the stored file back with its detected media type and an `ETag` of the hash.
A job's output that ran in the runtime process is put into the artifact store the first time it is downloaded, after its delivered file is checked against the recorded hash.
Unknown ids are 404 `ARTIFACT_NOT_FOUND`, and a job without a receipt or an unknown execution id is 404 `RECEIPT_NOT_FOUND`.

### The OpenAPI document

The route table is the single source for dispatch and for the document.
`buildOpenApi(routes)` renders an OpenAPI 3.1 document from it, with the bearer security scheme, the shared component schemas, and `$ref`s to the committed execution and workflow JSON Schemas, and `pnpm gen:openapi` writes it to `packages/cli/schemas/api/openapi.json`.
A test fails when the committed file differs from what the generator renders, when a route in the table is not documented, or when a documented method and path is not served.

### The SDK, and why the CLI has its own client

`@vibeframe/sdk` (`packages/sdk`) is a private workspace package, built with `tsc`, with no dependencies at all.
It uses the platform's `fetch` and web streams, so it runs on Node 20 or later and in any runtime that has them.
`createClient({ baseUrl, token, fetch? })` returns a client with `health()`, `capabilities.list()`, `providers.list()`, `models.list()`, `operations.validate()`, `operations.estimate()`, `jobs.submit()`, `jobs.get()`, `jobs.list()`, `jobs.wait()`, `jobs.subscribe()`, `jobs.cancel()`, `jobs.retry()`, `jobs.approve()`, `artifacts.upload()`, `artifacts.download()`, `receipts.get()` and `receipts.forJob()`, with exported request and response types for each.
Every non-2xx answer is thrown as a `VibeFrameApiError` carrying `code`, `message`, the HTTP `status`, `retryable`, `suggestion` and `data`.
`jobs.subscribe` reconnects a dropped stream with the last seq it yielded, at most five times by default with a short backoff, and never yields a seq twice.
`jobs.wait` follows the same stream and reads the job before and after, so it resolves with the final job even when the stream cannot be kept open.
The SDK decides nothing: policy, budget, approval and path rules stay in the runtime.

The SDK has a devDependency on `@vibeframe/cli`, so that turbo builds the CLI before the SDK's tests, which spawn real runtimes from the built CLI.
Its built output imports neither `@vibeframe/cli` nor `@vibeframe/ai-providers`.
Because the SDK depends on the CLI for its tests, the CLI cannot depend on the SDK without a workspace cycle.
So `vibe job submit|inspect|list|cancel|retry|events` with `--runtime-url` use `packages/cli/src/api/client.ts`, a small `fetch` caller that sends the token and the schema version and rebuilds the runtime's structured error, so a refusal over HTTP exits the CLI as the same refusal would locally.
It reads no state directory and no lock file.

## Error codes

These are structured errors from `httpApiError` in `commands/output.ts`, except `RUNTIME_UNAUTHORIZED`, which is the existing `jobError` code, and `APPROVAL_NOT_ALLOWED`, the existing `policyError` code.

| Code | Exit | HTTP | When |
| --- | --- | --- | --- |
| `SCHEMA_VERSION_UNSUPPORTED` | 2 | 400 | The header or body states a schema version other than `1`. |
| `RUNTIME_UNAUTHORIZED` | 1 | 401 | The bearer token is missing or wrong, or the approval token was sent to a route other than approve. |
| `ORIGIN_NOT_ALLOWED` | 2 | 403 | The request carries an `Origin` header: a web page sent it. |
| `HOST_NOT_ALLOWED` | 2 | 403 | On a runtime without authentication, the `Host` is not a loopback name. |
| `APPROVAL_NOT_ALLOWED` | 2 | 403 | The approve route got the API token instead of the approval token, or the runtime runs without authentication. |
| `PATH_NOT_ALLOWED` | 2 | 403 | A file parameter, a `cwd` or an import path is outside the workspace, the artifact store (inputs only) and the allowed roots. |
| `URL_NOT_ALLOWED` | 2 | 403 | A remote artifact URL has another scheme or reaches a non-public address, directly or through a redirect. |
| `ROUTE_NOT_FOUND` | 3 | 404 or 405 | No route has that path (404), or the path does not take that method (405, with `Allow`). |
| `ARTIFACT_NOT_FOUND` | 3 | 404 | No artifact with that sha256. |
| `RECEIPT_NOT_FOUND` | 3 | 404 | No receipt for that execution id, or the job has none yet. |
| `PAYLOAD_TOO_LARGE` | 2 | 413 | A JSON body over 1 MiB, or an upload or import over the artifact size limit. |
| `UNSUPPORTED_MEDIA_TYPE` | 2 | 415 | A non-empty body on a JSON route not sent as `application/json`. |
| `REMOTE_FETCH_FAILED` | 1 | 502 | A remote URL did not resolve, answered with an error, redirected too often, or its body failed; retryable. |
| `API_BIND_UNSAFE` | 2 | none | `vibe runtime start` with `--api-no-auth` on a non-loopback host; nothing binds. |

Every other structured error keeps its code and is answered under the status its code maps to in `api/errors.ts`:

- 400: `USAGE_ERROR`, `RUNTIME_PROTOCOL_ERROR`, and every other error that exits with the usage code (workflow validation included);
- 402: `BUDGET_EXCEEDED`, `WORKFLOW_BUDGET_EXCEEDED`;
- 403: `POLICY_DENIED`, `APPROVAL_REQUIRED`, `WORKFLOW_PATH_OUTSIDE_ROOT`;
- 404: `NOT_FOUND` and every code ending in `_NOT_FOUND` (`JOB_NOT_FOUND`, `WORKFLOW_RUN_NOT_FOUND`);
- 409: `IDEMPOTENCY_CONFLICT`, `JOB_NOT_CANCELLABLE`, `JOB_ALREADY_TERMINAL`, `JOB_NOT_RETRYABLE`, `RETRY_NEEDS_ACKNOWLEDGEMENT`, `JOB_NOT_WAITING_APPROVAL`, `WORKFLOW_NOT_WAITING_APPROVAL`, `WORKFLOW_NOT_RESUMABLE`;
- 500: anything else, including a handler that throws (`RUNTIME_ERROR`), after which the server keeps serving.

An error body is `{schemaVersion, error: {code, message, suggestion?, retryable, errorKind?, exitCode, data?}}`, built from the unchanged `StructuredError`, so `code` and `data` are what the CLI prints and the MCP tools return.

## What is not built

- TLS termination, multiple users or accounts, scopes beyond the API token and the approval token, token rotation without a restart, rate limiting, CORS and browser clients.
- Webhooks or callbacks, a WebSocket transport, and event streams for workflow runs or for all jobs at once.
- HTTP routes for workflow resume, approve or reject, for job reject, and for the policy and budget, which stay CLI-only.
- Routing the MCP server or any CLI command other than the six `vibe job` commands through HTTP, and removing the loopback transport.
- SDKs in other languages, a client generated from the OpenAPI document, and publishing the SDK to npm.
- The caller context block for integrations (`application`, `external_project_ref`) beyond a plain correlation id.
- Artifact retention, cleanup and deduplication reporting beyond the content-addressed store.
- A `vibe runtime stop` command, daemonization and service installers.

## Consequences

Positive:

- An application can drive VibeFrame over a documented protocol from its own process, and gets the same refusals, codes and receipts the CLI and MCP get, because the same engine and contract answer all three.
- Policy, budget and path rules have no second implementation: the handlers pass requests through, and the SDK and the CLI client decide nothing.
- A client can lose its connection without losing events or cancelling work, and resume a stream from the last id it saw.
- The committed OpenAPI document cannot drift from the served routes.
- Nothing listens beyond loopback unless asked, and never without a token.
- A web page in the user's browser cannot drive the API, with or without authentication.
- An agent handed the API token cannot approve its own spend.
- The existing CLI, MCP and loopback paths behave as before.

Negative:

- Whoever holds the API token can submit paid work, and whoever holds the approval token can approve it; on a non-loopback bind, without TLS in front, anyone who can read the traffic can take either.
- An agent running as the operator's user can read both token files, as it can run the CLI.
- The API is plain HTTP with two shared tokens, which suits one operator, not a team.
- Redaction is a backstop with known gaps, not a guarantee, for keys outside the environment and for providers outside `providerRequest`.
- Two transports serve the same runtime, so a change to how clients reach it must keep both in mind.
- The CLI's HTTP client and the SDK are two small clients of one API, kept apart to avoid a workspace cycle.
- Everything here is verified against mock providers, the fake provider network and loopback sockets; no live provider and no real remote host was used.
