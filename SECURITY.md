# Security Policy

## Security Architecture

This MCP server is designed for high-privilege Apple App Store Connect API credentials and enforces defense-in-depth at every boundary:

1. **100% Local Execution & Zero Telemetry:** Your `.p8` private key never leaves your machine. The server sends zero analytics, telemetry, or unsolicited network requests; outbound traffic goes strictly to `https://api.appstoreconnect.apple.com` (and Apple presigned upload URLs when uploading media/builds).
2. **Short-Lived ES256 JWTs (`jose`):** Tokens are signed locally with a 12-minute auto-refresh window (Apple max: 20 minutes). `init` and `doctor` warn if `.p8` file permissions are looser than `0600`.
3. **No-Redirect Auth Protection:** Automatic HTTP redirects are disabled (`redirect: "manual"`) on all authenticated requests so `Authorization: Bearer` headers are never forwarded across hosts.
4. **Recursive Secret Redaction:** `Authorization` headers, `.p8` PEM contents, `demoAccountPassword`, and webhook `secret` fields are redacted from all tool outputs, error responses, and `stderr` debug traces.
5. **Dual-Layer Read-Only Mode (`ASC_READ_ONLY=1`):** Omits every write tool at MCP registration **and** refuses any non-`GET` request inside the HTTP client (`403 READ_ONLY`).
6. **Strict Write Governance:** Every mutating tool requires strict JSON boolean `confirm: true`, a non-empty `reason`, supports `dryRun: true`, never retries non-`GET` writes on 5xx/network errors, and writes an append-only JSONL audit log (with secrets redacted).
7. **Indirect Prompt-Injection Isolation:** External user-generated content (such as App Store customer reviews) is wrapped in explicit untrusted-data boundaries (`untrustedExternalContent: true`) to prevent hostile reviews from hijacking agent tool calls.
8. **Static Tool Annotations & Immutability:** Every tool is strictly read-only or write-only with explicit `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint`, and tool descriptions are snapshot-pinned in CI.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, use GitHub Security Advisories (**Security → Advisories → Report a vulnerability**) on this repository, or open a private security report with:

- A clear description of the vulnerability and potential impact
- Steps to reproduce (without real Apple credentials)
- Any suggested fix or mitigation

We aim to acknowledge reports within 48 hours and publish a patched release promptly.
