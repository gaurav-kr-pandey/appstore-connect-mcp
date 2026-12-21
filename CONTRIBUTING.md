# Contributing

Thank you for contributing to **appstore-connect-mcp**!

All contributions to this repository are governed by the **Apache License, Version 2.0** ([LICENSE](LICENSE)), the [Code of Conduct](CODE_OF_CONDUCT.md), and the Developer Certificate of Origin below.

## Developer Certificate of Origin (DCO 1.1)

By opening a pull request, you certify that you have the right to submit the work under the project's Apache-2.0 license. Please sign off your commits using `git commit -s` (`--signoff`), which adds:

```text
Signed-off-by: Your Name <your-github-handle@users.noreply.github.com>
```

> **Privacy Tip:** Use a GitHub `noreply` email address in git commits so your personal email is never exposed in public git history.

## Engineering Standards

1. **Zero `stdout` Contamination:** Never use `console.log()` in server runtime code (`src/`, outside `src/cli/`). Biome enforces `noConsole` strictly so `stdio` JSON-RPC framing stays pristine.
2. **Strict Read/Write Tool Separation:** Never build a dual-mode tool that both reads and writes. Every tool must declare all four MCP `ToolAnnotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) with `isWrite === !annotations.readOnlyHint`.
3. **Write Safety:** Every write tool must use `runGuardedWrite()` / `requireWriteConfirm()` (`confirm: true` + non-empty `reason`), log via the JSONL audit logger, and support `dryRun: true`.
4. **Zero Private Data in Code, Commits, or Fixtures:** Never include personal emails, phone numbers, real App IDs/Team IDs, or `.p8` keys. Use synthetic test values (`1234567890`, `com.example.app`, `test@example.com`). Always run `npm run check:pii` before opening a PR.
5. **100% Official Apple API Only:** Do not add undocumented Apple web portal endpoints or browser scraping to this package.
6. **Pin Tool Catalog Snapshots:** If adding or modifying tools, update the catalog snapshot in `tests/tools-and-openapi.test.ts` and STDIO protocol assertions in `tests/stdio-protocol.test.ts`.

## Local Development & Verification

```bash
npm install
npm run verify        # lint, typecheck, OpenAPI check, server.json check, PII hygiene check, build, full tests
npm run test:coverage # inspect branch & line coverage
```
