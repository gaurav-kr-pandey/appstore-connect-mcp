# Changelog

All notable changes to `@gaurav-kr-pandey/appstore-connect-mcp` are documented in this file.

## [Unreleased]

## [1.0.3] - 2027-01-01

### Added & Improved

- **Zero-Friction Guided `init` Wizard (`src/cli/init.ts`, `src/cli/setup-helpers.ts`):**
  - Auto-scans `~/Downloads` & `~/.appstore` (with newest-first numbered picker), offers to open App Store Connect Team Keys directly in your browser (safely skipped over SSH/CI/non-TTY or `--no-browser`), and watches `~/Downloads` live for newly completed `AuthKey_*.p8` downloads while ignoring partial `.crdownload`/`.part`/`.download` files.
  - Handles all 26 audited setup edge cases with self-explanatory guidance: macOS TCC `EPERM` on `~/Downloads`, dragged folders (`EISDIR` auto-scan), Finder drag-and-drop quoted/escaped paths, iCloud Drive evicted `.icloud` stubs, wrong Apple file types (`.p12`/`.cer`/RSA/empty/HTML), Issuer UUID format validation retries, APNs/Individual-vs-Team-Key `401` checklist, `403` role/Agreements guidance (including Signing Inventory), corporate TLS proxy (`NODE_EXTRA_CA_CERTS`), live HTTP `Date` clock-skew detection, `nvm`/`fnm`/`volta` GUI `npx` PATH advisory, and clean `Ctrl+C` cancellation.
  - Offers default app pinning (`ASC_DEFAULT_BUNDLE_ID`), Core (39) vs All (72) toolsets choice, safe opt-in AI client auto-configuration (Antigravity, Cursor, Claude Desktop, Windsurf — creates `.bak` backup, preserves all other `mcpServers`, never overwrites malformed JSON, enforces `chmod 600`), and bundled `SKILL.md` installation.
- **Smart `doctor` Auto-Discovery & CLI Hardening (`src/cli/doctor.ts`, `src/cli/audit-log.ts`, `src/index.ts`):**
  - `doctor` now auto-discovers local AI client MCP configs when shell env vars aren't set, detects multi-client drift, verifies Apple server clock skew, catches corrupt `.asc-policy.json` / invalid `ASC_TOOLSETS` cleanly, and prints exact `nvm`/`fnm` `npx` paths.
  - Added Node `>= 20` check, aliased `setup` → `init`, rejected unknown CLI commands with closest-command suggestions instead of hanging in STDIO mode, and isolated `audit-log` from unrelated env typos.
- **Two-Tier Onboarding Docs & Smithery Zero-Key Inspection:**
  - Streamlined `README.md` to a 1-command Quickstart, published [`docs/SETUP_AND_TROUBLESHOOTING.md`](docs/SETUP_AND_TROUBLESHOOTING.md) (linked directly from CLI errors, including a copy-paste Team Admin key request template), and made `smithery.yaml` credentials optional for zero-key tool inspection.

## [1.0.2] - 2027-01-01

### Fixed & Improved

- **Live Apple API Fix (`asc_get_encryption_declarations`):** Switched from Apple's removed relationship route `/v1/apps/{appId}/appEncryptionDeclarations` (which returned live `404 PATH_ERROR`) to `/v1/appEncryptionDeclarations?filter[app]={appId}` — verified live against App Store Connect.
- **Setup & Onboarding Docs (`README.md`, `skills/appstore-connect/SKILL.md`):** Added step-by-step `.p8` Team API Key creation/download instructions (dedicated key guidance, Apple one-time download rule, `~/.appstore` `0600` permissions, Antigravity `mcp_config.json` & skill install) and removed a leading blank line in `SKILL.md` YAML frontmatter.
- **Release Automation (`.github/workflows/release.yml`):** Automated Official MCP Registry publishing via zero-secret GitHub Actions OIDC (`mcp-publisher login github-oidc`) with Cosign binary verification alongside npm OIDC Trusted Publishing.

## [1.0.1] - 2026-12-31

### Added

- **3 New Read-Only Diagnostic & Inventory Tools (72 total tools: 35 read-only + 37 write; 39 default <= 40 budget):**
  - `asc_get_signing_inventory` (`apps` toolset): Summarizes Bundle IDs (and enabled capabilities), Provisioning Profiles (flagging `INVALID`/expired profiles causing `ITMS-90889`), and Signing Certificates (flagging expired or expiring-within-30-days certs while omitting/redacting raw `certificateContent`/`profileContent`).
  - `asc_get_build_diagnostics` (`testflight` toolset): Fetches Apple's diagnostic signatures (`DISK_WRITES`, `HANGS`, `LAUNCHES`) with weight percentages and optimization insights for a build.
  - `asc_list_subscriptions` (`iap` toolset): Lists auto-renewable Subscription Groups, individual Subscriptions, `MISSING_METADATA` readiness counts, and Apple API 4.4.1 `subscriptionVersionIds`.
- **CLI Audit-Log Viewer & Graceful Shutdown:** Added `appstore-connect-mcp audit-log [--limit N] [--json]` (`src/cli/audit-log.ts`) for inspecting local redacted write history and clean `SIGINT`/`SIGTERM` MCP server shutdown.
- **Agent Skill, Ecosystem Discovery & Official MCP Inspector Suite:** Added installable [`skills/appstore-connect/SKILL.md`](skills/appstore-connect/SKILL.md), [`llms.txt`](llms.txt), [`glama.json`](glama.json), [`smithery.yaml`](smithery.yaml), [`.asc-policy.example.json`](.asc-policy.example.json), and `npm run test:inspector` (`scripts/test-mcp-inspector.mjs`) validating tools, resources, prompts, and policy linting via `@modelcontextprotocol/inspector --cli`.
- **OpenSSF Gold Coverage, SRE Soak/Memory Gates & Acceptance Specification:** Published [`docs/ACCEPTANCE_AND_RELIABILITY.md`](docs/ACCEPTANCE_AND_RELIABILITY.md) and enforced hard OpenSSF Gold V8 coverage thresholds (`>= 90%` statements, `>= 90%` lines, `>= 85%` functions, `>= 80%` branches — achieving `95.45%` statements / `80.36%` branches), 50-iteration zero-flake soak + tail-latency + `500 MiB` streaming memory/chunk-retry benchmark (`npm run test:reliability`, `peakRSS ~124 MB`), clean-room `.tgz` smoke test (`npm run test:pack`), proactive Apple `X-Rate-Limit` low-quota pacing, and idempotent per-chunk presigned `PUT` transient retries across Node 20, 22, and 24 CI.
- **Source & Compiled Artifact Attribution (`Apache-2.0` SPDX):** Stamped all `src/**/*.ts` and compiled `dist/**/*.js` files with `Copyright 2026 Gaurav Pandey` and `SPDX-License-Identifier: Apache-2.0` headers, enforced automatically by `npm run check:pii` and `npm run test:pack`.

### Improved & Fixed

- **Automatic `ASC_DEFAULT_BUNDLE_ID` Resolution (`FR-01.1`):** All app-scoped tools now auto-resolve and cache `ASC_DEFAULT_BUNDLE_ID` via `/v1/apps?filter[bundleId]=...` when `appId` and `ASC_DEFAULT_APP_ID` are omitted.
- **Expanded Pre-Submission Policy Gate & API 4.4.1 Bundling (`FR-03.6`, `FR-08.1`, `FR-10.3`):** `asc_create_and_submit_review` now supports `subscriptionVersionIds` alongside `inAppPurchaseVersionIds`, and blocks missing demo credentials (`demoAccountRequired=true`), `MISSING_METADATA` draft `promotedPurchases`, and incomplete primary-locale screenshots before submission. `asc_list_iaps` and `asc_diagnose_iap_readiness` now surface `inAppPurchaseVersionIds`.
- **Human-Readable Category Normalization & Deep Analytics Drill-Down (`FR-06.1`, `FR-11.4`):** `asc_update_app_info` normalizes human labels like `"Photo & Video"` to `"PHOTO_AND_VIDEO"`, and `asc_get_analytics_summary` supports `reportId` instance listing, `instanceId` segment listing, and `downloadSampleSegment: true` signed TSV previews.
- **OpenAPI v4.6.1 Wire-Contract & Upload Hardening:** Verified all domain HTTP endpoints, query filters, and `include`/`sort` enums against Apple OpenAPI `v4.6.1` in CI; hardened partial `FileHandle.read` chunk loops, full-file ISO BMFF `moov`/`mvhd` video inspection, JPEG `0xFF` fill-byte parsing, 10-slot screenshot replacement (`deleteFirstWhenFull`), serialized rate limiting, and lean production builds (`sourceMap: false`).

## [1.0.0] - 2026-12-21

### Changed & Added

- **Licensing & Legal Hardening:** Adopted **Apache License, Version 2.0** ([LICENSE](LICENSE)) with mandatory attribution [NOTICE](NOTICE) (Section 4(d)), explicit [TRADEMARK.md](TRADEMARK.md) brand-separation policy, [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and Developer Certificate of Origin (DCO 1.1) sign-off policy in [CONTRIBUTING.md](CONTRIBUTING.md).
- **Supply-Chain & Repository Governance:** Added GitHub CodeQL v3 SAST workflow (`.github/workflows/codeql.yml`), grouped Dependabot updates (`.github/dependabot.yml`), `.github/CODEOWNERS`, YAML Issue Forms with credential-safety reminders, and PR verification checklist.
- **Expanded Privacy & Secret Hygiene Scanner:** Extended `scripts/check-public-hygiene.mjs` to scan all repo files, git tracked secret configs, local home-directory paths, cloud/API token prefixes, and git commit author/committer history for personal email leaks.
- **Production-Ready Documentation:** Upgraded `README.md` with VS Code / Claude Code / Claude Desktop / Antigravity / Cursor / Windsurf / Codex snippets, MCP Inspector debug command, example prompts, STDIO hygiene guarantees, and Apache-2.0 attribution/trademark terms.

## [0.2.0] - 2026-12-21

### Added

- **Complete 69-tool surface (32 read-only + 37 policy-guarded write tools, zero dual-mode tools)** across all 10 toolsets (37 loaded by default under the 40-tool context budget).
- **Pure-JS Media & Build Upload Engine** (`src/upload/media-inspector.ts`, `src/upload/chunked-uploader.ts`):
  - Zero-dependency PNG/JPEG header parser detecting exact dimensions and alpha channels (`colorType` 4/6 and `tRNS` transparency) before upload.
  - Pure-JS ISO BMFF (`ftyp`/`mvhd`) video duration validator enforcing Apple's 15–30s App Preview requirement.
  - Streaming file MD5 + SHA-256 checksums and memory-safe offset/length chunked `PUT` uploader (`AscHttpClient.putPresignedChunk`) with strict `ASC_READ_ONLY`, HTTPS-only, `redirect: "manual"`, and zero-Bearer guarantees.
- **Apps, Versions & TestFlight Writes** (`src/domains/apps-write.ts`, `versions-write.ts`, `testflight-write.ts`):
  - `asc_update_app_info` (policy-linted), `asc_update_app_tag_visibility` (`visibleInAppStore`), `asc_create_version` (defaults `MANUAL`), `asc_attach_build` (enforces `minOsVersionFloor`), `asc_sync_version_localizations` (policy-linted batch upsert with `dryRun` diffs, per-locale `409` lock isolation, and `notifications/progress`), `asc_update_review_details` (`clearDemoCredentials: true`).
  - Native Apple API 4.1 `asc_upload_build` (`.ipa`/`.pkg` with duplicate pre-check and dual SHA-256/MD5 `sourceFileChecksums`), `asc_update_testflight_metadata`, `asc_upsert_beta_group`, `asc_add_beta_tester` (graceful 409 existing-tester fallback), `asc_remove_beta_tester`, `asc_assign_build_to_beta_group`, `asc_expire_build`.
- **Media Pipeline & IAP v2 Writes** (`src/domains/media-write.ts`, `iap-write.ts`):
  - `asc_upload_media_asset`, atomic `asc_replace_media_slot` (upload → poll `COMPLETE` → reorder → delete old), `asc_reorder_media`, `asc_delete_media_asset`, `asc_set_preview_poster_frame`.
  - `asc_create_iap`, `asc_update_iap`, `asc_upsert_iap_localization`, `asc_set_iap_availability`, `asc_set_iap_price_schedule` (availability-first + undated baseline + `acknowledgeReplacesAll`), `asc_upload_iap_review_screenshot` (to-one delete-before-replace), `asc_enable_iap_family_sharing` (`acknowledgeIrreversible` + review-lock pre-check), `asc_upsert_promoted_iap`, `asc_delete_promoted_iap`.
- **Pricing, Pre-Submission Gate, Fail-Stop Launch Cutover & Growth Writes** (`src/domains/pricing-write.ts`, `reviews-write.ts`, `growth-write.ts`):
  - `asc_update_app_price_schedule`, `asc_create_and_submit_review` (full `FR-03.6` Pre-Submission Policy Gate + API 4.4.1 `inAppPurchaseVersion` bundling), `asc_cancel_review_submission`, `asc_release_version`, `asc_set_phased_release`, `asc_execute_launch_cutover` (ordered fail-stop orchestrator halting before release on any price verification mismatch), `asc_reply_customer_review`, `asc_update_accessibility_declaration`, `asc_upsert_nomination`.
- Comprehensive Phase 2 & 3 unit, uploader, policy-gate, and fail-stop cutover tests (`tests/writes-and-uploads.test.ts`).

## [0.1.0] - 2026-12-20

### Added

- Initial security-hardened read-only foundation (33 tools, 2 MCP Resources, 5 MCP Prompts), local ES256 JWT manager (12-min refresh), dual-layer `ASC_READ_ONLY=1`, Apple Review Policy & ASO Linter (`5.2.5`, `5.2.1`, `2.3.7`), one-call `asc_get_app_audit`, bundled Apple OpenAPI v4.6.1 escape hatch (1,342 operations), prompt-injection UGC isolation on customer reviews, `init`/`doctor` CLI, Official MCP Registry `server.json`, and STDIO end-to-end tests.
