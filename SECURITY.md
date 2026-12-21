# Security Policy

## Supported Versions

| Version   | Supported |
| --------- | :-------: |
| `1.x`     |    Yes    |
| `0.2.x`   |    Yes    |
| `< 0.2.0` |    No     |

## Security Architecture

This MCP server handles high-privilege Apple App Store Connect API credentials and enforces defense-in-depth at every boundary:

1. **100% Local Execution & Zero Telemetry:** Your `.p8` private key never leaves your machine. The server sends zero analytics, telemetry, or unsolicited network requests; outbound traffic goes strictly to `https://api.appstoreconnect.apple.com` (and Apple presigned storage URLs for media/build uploads and analytics report downloads, always without ASC Bearer headers).
2. **Short-Lived ES256 JWTs (`jose`):** Tokens are signed locally with a 15-minute expiration and 12-minute proactive refresh (Apple max: 20 minutes). `init` and `doctor` warn if `.p8` file permissions are looser than `0600`.
3. **No-Redirect Auth Protection:** Automatic HTTP redirects are disabled (`redirect: "manual"`) on all authenticated requests and presigned uploads so credentials are never forwarded across hosts.
4. **Recursive Secret Redaction:** `Authorization` headers, `.p8` PEM blocks, JWT triples, `demoAccountPassword`, and webhook `secret` fields are redacted from all tool outputs, error responses, audit logs, and `stderr` debug traces.
5. **Dual-Layer Read-Only Mode (`ASC_READ_ONLY=1`):** Layer 1 omits all 37 write tools at MCP registration; Layer 2 rejects any non-`GET` request (including presigned `PUT` chunks) inside `AscHttpClient` (`403 READ_ONLY_MODE`) before signing a JWT or calling `fetch`.
6. **Strict Write Governance:** Every mutating tool requires strict JSON boolean `confirm: true` (rejecting `"true"`/`1`), a non-empty `reason`, supports `dryRun: true`, never retries `POST`/`PATCH`/`DELETE` on 5xx/network errors, enforces secondary explicit acknowledgements (`acknowledgeIrreversible`, `acknowledgeReplacesAll`, `acknowledgeWithdrawsReview`) on high-impact actions, and writes an append-only `0600` JSONL audit log.
7. **Indirect Prompt-Injection Isolation:** External user-generated content (App Store customer reviews) is wrapped in explicit untrusted-data boundaries (`untrustedExternalContent: true`) separating untrusted review text from agent instructions.
8. **Static Tool Annotations & Description Pinning:** Every tool is strictly read-only or write-only with explicit `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint`, enforced by a startup invariant and CI snapshot tests.

## Threat Model & Security Boundaries

- **Local Trust Model:** Like other local STDIO MCP servers, this process runs under your local OS user privileges and trusts its local host environment, MCP client, and configured environment variables.
- **Intended Features (Not Vulnerabilities):** Executing confirmed write operations when `ASC_READ_ONLY` is disabled and `confirm: true` + `reason` are explicitly provided, reading user-specified local metadata/media files passed into upload/lint tools, and writing the local audit log to `ASC_AUDIT_LOG_PATH` are intentional documented behaviors.
- **Least Privilege Recommendation:** Start with `ASC_READ_ONLY=1` for daily audits, and use the minimum App Store Connect API key role required for your workflow.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues or pull requests.

Instead, use GitHub Security Advisories (**Security → Advisories → Report a vulnerability**) on this repository and include:

- A clear description of the vulnerability and potential impact
- Minimal steps to reproduce (using synthetic values — **never** include real Apple `.p8` keys, Issuer IDs, or private tokens)
- Any suggested fix or mitigation

We aim to acknowledge reports within 48 hours and publish a patched release with npm OIDC provenance promptly.
