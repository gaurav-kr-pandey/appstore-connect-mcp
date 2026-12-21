# Contributing

Thank you for contributing to **appstore-connect-mcp**!

## Engineering Standards

1. **Zero `stdout` contamination:** Never use `console.log()` in server runtime code (`src/`, outside `src/cli/`). Biome enforces `noConsole` strictly so `stdio` JSON-RPC framing stays pristine.
2. **Strict Read/Write Tool Separation:** Never build a dual-mode tool that both reads and writes. Every tool must declare all four MCP `ToolAnnotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) accurately.
3. **Write Safety:** Every write tool must run through `requireWriteConfirm()` (`confirm: true` + non-empty `reason`), log via the JSONL audit logger, and support `dryRun: true` wherever practical.
4. **Zero Private Data in Code or Fixtures:** All test fixtures must use synthetic IDs (`1234567890`, `com.example.app`, `test@example.com`). Run `npm run check:pii` before opening a PR.
5. **100% Official Apple API Only:** Do not add undocumented Apple web portal (`/iris/`) endpoints or browser scraping to this package.

## Local Development

```bash
npm install
npm run verify   # lint, typecheck, openapi check, server.json check, PII hygiene check, build, unit tests
```
