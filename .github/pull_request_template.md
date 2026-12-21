## Summary

<!-- Describe what this PR changes and why. -->

## Related Issue

<!-- Closes #... -->

## Type of Change

- [ ] Bug fix (non-breaking change)
- [ ] New feature / tool / policy rule
- [ ] Breaking change
- [ ] Documentation / governance / CI

## Security & Quality Checklist

- [ ] Commits include DCO sign-off (`git commit -s`) using a privacy-safe email (e.g. GitHub `noreply`).
- [ ] Zero `console.log()` added in server runtime (`src/` outside `src/cli/`).
- [ ] Strict read/write tool separation preserved (`isWrite === !annotations.readOnlyHint`, zero dual-mode tools).
- [ ] All write tools enforce `runGuardedWrite()` / `confirm: true` + `reason`, support `dryRun: true`, and redact secrets.
- [ ] Zero private credentials, real App IDs, personal emails, or undocumented Apple endpoints added.
- [ ] `npm run verify` passes cleanly (`lint`, `typecheck`, `check:openapi`, `check:server-json`, `check:pii`, `build`, `test`).
