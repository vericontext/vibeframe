# Eikonexus integration example

This directory is a small client that uses a VibeFrame runtime as the execution backend of a creative application, in the way Eikonexus is meant to.
It talks to the runtime over the HTTP execution API only.
It shares no filesystem with the runtime: its input reaches the runtime by upload, and the output comes back by download.

The real Eikonexus application has not been integrated with VibeFrame.
Nothing here is part of Eikonexus, and nothing here was run against it.

## What it needs

Node 20 or later, and nothing else.
The files import only `node:` built-ins and each other, there is no `package.json`, and there is nothing to install.
The directory can be copied anywhere and run from there.

- `client.mjs` is the entry point with the four modes below.
- `api.mjs` holds the HTTP and Server-Sent Events helpers on the global `fetch`.
- `receipt.mjs` holds the receipt version check and the correlation check.

It is configured only from arguments or the environment:

| Option | Environment variable | What it is |
| --- | --- | --- |
| `--url` | `VIBEFRAME_RUNTIME_URL` | The runtime's base URL. |
| `--token` | `VIBEFRAME_RUNTIME_TOKEN` | The runtime's API token. |
| `--approval-token` | `VIBEFRAME_RUNTIME_APPROVAL_TOKEN` | The runtime's approval token, needed only to approve spend. |
| `--correlation-id` | `VIBEFRAME_CORRELATION_ID` | This application's correlation id; `run` and `leave` make one when it is absent. |
| `--provider` | | The video provider to ask for (default `grok`). |
| `--project-ref` | | The external project reference sent in the caller context. |

On an API error the client prints `<CODE>: <message>` on stderr and exits 1; a usage error exits 2.
A wrong token, for example, prints `RUNTIME_UNAUTHORIZED: ...`.

## Start a test runtime

The commands below start the runtime fixture, `packages/cli/src/testing/runtime-fixture.ts`.
It is a test-only entry point, not a product command.
It runs a real VibeFrame runtime, but its video providers are simulated on a fake provider network inside that process, so no request leaves the machine and nothing is paid.
Its simulated video jobs keep running until the gate file exists.

Run these from the repository root after `pnpm install` and `pnpm build`:

```sh
RUNTIME_ROOT="$(mktemp -d)"
echo '{"maxSpendUsd":"100.00","approvalThresholdUsd":"0.01"}' > "$RUNTIME_ROOT/policy.json"
export VIBEFRAME_API_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))')"
export VIBEFRAME_API_APPROVAL_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))')"
node --import tsx packages/cli/src/testing/runtime-fixture.ts \
  --state-dir "$RUNTIME_ROOT/state" \
  --policy-file "$RUNTIME_ROOT/policy.json" \
  --gate-file "$RUNTIME_ROOT/gate" \
  --api-port 8787
```

The policy's approval threshold of $0.01 makes every video job wait for approval, so the flow shows the approval step.
The fixture prints one JSON ready line with `apiUrl`, here `http://127.0.0.1:8787`.
It reads both tokens from the environment and prints only the API token.

## Run the client

In a second terminal, give the client the URL and the two tokens, and run it from an empty directory of its own:

```sh
export VIBEFRAME_RUNTIME_URL=http://127.0.0.1:8787
export VIBEFRAME_RUNTIME_TOKEN=<the value of VIBEFRAME_API_TOKEN>
export VIBEFRAME_RUNTIME_APPROVAL_TOKEN=<the value of VIBEFRAME_API_APPROVAL_TOKEN>
cd "$(mktemp -d)"
```

### run: the whole flow

Open the gate first, so the simulated provider finishes the job:

```sh
touch "$RUNTIME_ROOT/gate"    # in the runtime's terminal
node <repository>/examples/eikonexus-integration/client.mjs run --correlation-id demo-1
```

It prints one line per step and exits 0:

1. `health` and `capabilities`: it reads the runtime's id and checks that `video.generate` is offered on the provider.
2. `estimate`: the estimated cost and the policy's decision.
3. `upload`: a small PNG built in memory goes to `POST /v1/artifacts`.
4. `submit`: `video.generate` with `image` set to the uploaded artifact and with the caller context `{application, correlationId, externalProjectRef}`.
5. `event`, `approve`, `resume`, `follow`: it follows the job's event stream, approves the job with the approval token when it waits for approval, drops the stream once and resumes it with `Last-Event-ID`, and waits for the job to end.
6. `submit-second`, `cancel`, `cancelled`: a second job is submitted, cancelled, and observed cancelled. A job the runtime is already running on its own machine cannot be cancelled (the `mock` provider starts at once): the client then prints `not-cancelled` with the state the job ended in, and goes on.
7. `receipt`: the first job's receipt, after the version check.
8. `download`: the output is downloaded with `GET /v1/artifacts/{sha256}` into the current directory and its sha256 is checked against the receipt.
9. `correlate`: the receipt carries this client's correlation id and the runtime's id.

### leave and collect: a client that goes away

Remove the gate so the next job stays running, then submit and leave:

```sh
rm -f "$RUNTIME_ROOT/gate"    # in the runtime's terminal
node <repository>/examples/eikonexus-integration/client.mjs leave --correlation-id demo-2
```

It uploads, submits, approves, prints `job: <id>` and exits 0 while the job runs.
The job does not depend on the client: it keeps running in the runtime.

Later, a new process that knows only the URL, the API token and the correlation id collects the result:

```sh
touch "$RUNTIME_ROOT/gate"    # in the runtime's terminal: let the job finish
cd "$(mktemp -d)"
node <repository>/examples/eikonexus-integration/client.mjs collect --correlation-id demo-2
```

It lists the jobs with `GET /v1/jobs?correlationId=demo-2`, follows the job's events until it ends, downloads and verifies the output, checks the receipt's version and correlation id, and prints the receipt as JSON on the `receipt-json` line.

### check-receipt: the version check

```sh
node <repository>/examples/eikonexus-integration/client.mjs check-receipt receipt.json
```

It accepts a bare receipt or an API answer that wraps one.
A receipt whose `schemaVersion` has the major version this client reads (`"1"`) passes.
Any other major is refused with `RECEIPT_VERSION_UNSUPPORTED`, and the message names the version found and the one supported.
Within the supported major, members the client does not know are ignored.
It then prints the receipt's status on the `status` line and, when the receipt has an outcome section, its stop reason and four verdicts on the `outcome` line.

Only a `completed` receipt is a success.
A receipt is `partial` when its request carried an outcome contract and the output is whole but misses a requirement; the client treats it, like `failed`, as not successful.
In `run` and `collect` such a receipt stops the flow with `RECEIPT_NOT_COMPLETED`.
A receipt without an outcome section is read exactly as before.

## How it is tested

`packages/cli/src/api/example-client.process.test.ts` runs this flow in `pnpm test`.
It starts the fixture and the client as separate OS processes, from a copy of this directory outside the repository, with separate temporary directories for the runtime and the client.
`packages/cli/src/execution/receipt-compat.test.ts` runs `check-receipt` on the committed receipt fixtures.
`packages/cli/src/api/example-receipt.test.ts` reads receipts with and without an outcome section, and a `partial` one, through `receipt.mjs` and `check-receipt`.
Both run on one machine; neither has been run against a runtime on another host.
