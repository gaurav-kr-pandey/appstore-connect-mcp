# Changelog

All notable changes to `@gaurav-kr-pandey/appstore-connect-mcp` are documented in this file.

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
