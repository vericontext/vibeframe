# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in VibeFrame, please report it responsibly.

**Do NOT open a public GitHub issue for security vulnerabilities.**

Instead, report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**, or go straight to
<https://github.com/vericontext/vibeframe/security/advisories/new>.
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

Each command only requires the key for its specific provider. See [MODELS.md](MODELS.md) for which keys each command needs.

```bash
# Copy the example and fill in only the keys you need
cp .env.example .env
```

## Dependencies

We regularly audit dependencies for known vulnerabilities:

```bash
pnpm audit
```

## FFmpeg Security

VibeFrame runs FFmpeg and FFprobe as child processes with argument arrays, never through a shell, so a file name cannot inject a command.
If you find a path handling issue, please report it through the process above.
