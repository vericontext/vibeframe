# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in VibeFrame, please report it responsibly.

**Do NOT open a public GitHub issue for security vulnerabilities.**

Instead, report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**, or go straight to
<https://github.com/kiyeonjeon21/vibeframe/security/advisories/new>.
Only the maintainers can see the report.

You should receive an acknowledgment within 48 hours.
We will work with you to understand the issue and coordinate a fix before any public disclosure.

## Supported Versions

Security fixes go into the latest release on npm (`@vibeframe/cli` and `@vibeframe/mcp-server`).
Check yours with `vibe --version`.

| Version | Supported |
|---------|-----------|
| Latest  | Yes       |
| Older   | No        |

## API Key Safety

VibeFrame uses multiple AI provider API keys. Follow these practices:

### Do
- Store API keys with `vibe setup` (saved in `~/.vibeframe/config.yaml`) or in `.env` files (already in `.gitignore`)
- Use environment variables for CI/CD pipelines
- Rotate keys periodically
- Use provider-specific key scoping where available

### Don't
- Commit `.env` files to version control
- Share API keys in issues, PRs, or discussions
- Hardcode keys in source code
- Use production keys in development

### Required Keys

Each command only requires the key for its specific provider. See [the models page](docs/models.md#keys) for which keys each command needs.

```bash
# Copy the example and fill in only the keys you need
cp .env.example .env
```

## The Runtime And Its HTTP API (Experimental)

`vibe runtime start` runs the local runtime that executes durable jobs and, beside it, a versioned HTTP API under `/v1`.
Both are experimental: they are verified on mock providers, a fake provider network and loopback sockets on one machine, never on a real remote host.
The design is in [ADR 0003](docs/adr/0003-durable-jobs-and-local-runtime.md), [ADR 0006](docs/adr/0006-execution-api-and-sdk.md) and [ADR 0007](docs/adr/0007-caller-context-runtime-identity-and-remote-profiles.md), and the operator's guide in [docs/execution-api.md](docs/execution-api.md#security).

### Tokens

- **The loopback transport token.**
  The CLI talks to the runtime over `127.0.0.1` with a random token generated on every start and kept only in the owner-only lock file of the state directory.
- **The API token.**
  Every HTTP route needs `Authorization: Bearer <token>`.
  The token is `VIBEFRAME_API_TOKEN` when set, else the content of `--api-token-file`, else of `<state-dir>/api-token`, which is created owner-only (mode 0600) on the first start.
  It is printed only with `--show-api-token`.
- **The approval token.**
  Approving a job over HTTP takes a second, separate token (`VIBEFRAME_API_APPROVAL_TOKEN`, `--api-approval-token-file`, or `<state-dir>/api-approval-token`), which opens no other route and is never printed.
  An agent handed the API token can submit work but cannot approve its own spend.
  No MCP tool can approve a job or set the policy or the spend limit; approval is a person's decision at the CLI or over HTTP with the approval token.
- **Runtime profiles** in the user config name where a token is (`tokenFile`, `tokenEnv`), never the token, and a profile's token is sent only to that profile's URL.

Tokens are compared in constant time.

### Bind safety

The API binds `127.0.0.1` by default.
`--api-no-auth` is refused with `API_BIND_UNSAFE` unless the API binds a loopback address, before the runtime binds or takes its lock.
A request with an `Origin` header is refused, a JSON body must be sent as `application/json`, and on a runtime without a token a `Host` that is not a loopback name is refused, so a web page open in your browser cannot drive the runtime, even through DNS rebinding.

### Path containment

A file an API caller names (a job's file parameters, a working directory, an import path) must stay inside the job's workspace, the artifact store (inputs only), or a directory given with `--api-allow-root`, after `..` and symlinks are resolved; anything else is refused with `PATH_NOT_ALLOWED` before the file is touched.
An allowed root may not hold the state directory or a token file.
A workflow file is treated as untrusted: its paths must stay inside the directory it runs from or the artifact store (`WORKFLOW_PATH_OUTSIDE_ROOT`), its text is passed as data and never run, and it never reads the environment.

### Remote URLs (SSRF)

A URL the runtime fetches for a caller must be `http` or `https` and reach only public addresses, checked again at every redirect.
A private, loopback or link-local address (such as the cloud metadata address) is refused with `URL_NOT_ALLOWED`, and no request is sent to it.

### Redaction

Provider keys are stripped from provider errors at the source, in `providerRequest`.
As a backstop, every runtime log line, JSON response, event stream frame and response header passes through a redactor that replaces the provider keys in the runtime's environment, the API token, the approval token and the loopback token with `[REDACTED]`, in their raw, JSON-escaped, URL-encoded and base64 forms.

### What is not protected

- The API is plain HTTP.
  On a non-loopback bind without TLS in front (a reverse proxy) or a private network or VPN you trust, anyone who can read the traffic can take either token.
- Whoever holds the API token can submit paid work within the policy, and whoever holds the approval token can approve it.
  Two shared tokens suit one operator, not a team.
- Any process running as the operator's user, including an agent, can read the token files, as it can run the CLI.
- Redaction is a backstop with known gaps: a key split, hex-encoded, hashed or embedded at an offset in a longer base64 string is not recognized; a key read from a config or `.env` file rather than the environment is covered only at the source; and a key a client puts into its own request is stored in the job journal as sent.
- A budget stops the next job from being accepted; it does not stop an overrun already in flight at a provider.
- The policy and the shared budget gate the execution layer only.
  `vibe generate`, `vibe edit`, `vibe build`, `vibe run` pipelines and the other existing commands keep their own `--max-cost` ceilings instead.
- Receipts are not signed, and outcome verdicts say what was measured, not that the content is safe or correct.
- Nothing in the runtime limits which provider a key can reach beyond the policy you set; scope keys at the provider where you can.

## Dependencies

We regularly audit dependencies for known vulnerabilities:

```bash
pnpm audit
```

## FFmpeg Security

VibeFrame runs FFmpeg and FFprobe as child processes with argument arrays, never through a shell, so a file name cannot inject a command.
If you find a path handling issue, please report it through the process above.
