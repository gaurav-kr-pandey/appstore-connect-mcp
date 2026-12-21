# App Store Connect MCP Server

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](package.json)
[![Apple ASC OpenAPI v4.6.1](https://img.shields.io/badge/Apple%20ASC%20OpenAPI-v4.6.1%20(1%2C342%20ops)-black.svg)](src/openapi/schema-index.json)
[![Zero Telemetry](https://img.shields.io/badge/telemetry-none-success.svg)](SECURITY.md)

**A security-hardened, policy-aware Model Context Protocol (MCP) server for Apple's App Store Connect API (v1–v4.6+).**

Built for iOS, macOS, tvOS, and visionOS developers who want AI assistants (Antigravity, Claude Code, Claude Desktop, Cursor, Windsurf, Codex) to audit releases, catch App Review rejections **before** submission, inspect builds/IAPs/pricing/reports, and safely interact with all **1,342 official Apple REST endpoints** — without risking accidental launches, leaked credentials, or prompt-injection attacks.

---

## Why This MCP Server?

| Capability                                      | What You Get                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Apple Review Policy & ASO Linter**            | Offline + live lint rules for **Guideline 5.2.5** (Apple trademarks in Name/Subtitle), **Guideline 5.2.1** (competitor keywords), **Guideline 2.3.7** (multilingual prices/`free`/`trial`/`no subscription` outside Description), character limits (`30/30/100/170/4000`), duplicate keywords, and custom `.asc-policy.json` rules.                                                |
| **One-Call End-to-End Store Audit**             | `asc_get_app_audit` checks App Info, Categories, Versions, `buildBundles` (`minimumOsVersion` floor regressions like `26.5 > 15.0`), export compliance, `MISSING_METADATA` IAPs, TestFlight placeholder copy, hidden stale demo credentials, Accessibility labels, and live metadata lint in a single read-only call.                                                              |
| **Security-First Architecture**                 | Dual-layer `ASC_READ_ONLY=1` (omits write tools **and** blocks non-GET in HTTP client before JWT signing), zero dual-mode tools, recursive secret redaction (`demoAccountPassword`, PEMs, JWTs, headers), `redirect: "manual"`, no automatic retries on `POST`/`PATCH`/`DELETE`, strict JSON boolean `confirm: true` + `reason`, and append-only `0600` JSONL write audit logging. |
| **Indirect Prompt-Injection Defense**           | App Store customer reviews (`asc_list_customer_reviews`) are wrapped in an explicit `untrustedExternalContent` envelope separating untrusted user text from agent instructions.                                                                                                                                                                                                    |
| **Full Official Apple OpenAPI v4.6.1 Coverage** | Curated high-signal tools **plus** a spec-validated OpenAPI escape hatch (`asc_api_search`, `asc_api_describe`, `asc_api_get`, `asc_api_mutate`) indexing **1,342 official Apple endpoints** (including API 4.1 `buildBundles`, 4.4.1 `inAppPurchaseVersions`, and 4.5.1 `appAssetLibraries`).                                                                                     |
| **100% Official Apple REST API**                | Zero private `/iris/` web scraping, zero headless browsers, zero telemetry. Portal-only Apple surfaces are bridged cleanly via deep links (`asc_get_portal_action_links`) and reply drafts (`asc_prepare_resolution_reply`).                                                                                                                                                       |
| **First-Class MCP Primitives**                  | Ships with **69 annotated tools** (32 read-only + 37 policy-guarded write tools across 10 toolsets), **2 MCP Resources** (`asc://policy/guidelines`, `asc://spec/info`), **5 reusable MCP Prompts** (slash commands), and real `notifications/progress` streaming during build polling, uploads, and batch localization sync.                                                      |

---

## 60-Second Quickstart

### 1. Create an App Store Connect API Key

Go to **App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys**, generate an API key (`.p8`), and tighten its file permissions:

```bash
chmod 600 ~/path/to/AuthKey_XXXXXXXXXX.p8
```

> **Tip (Principle of Least Privilege):** If you only want audits and diagnostics, start with `ASC_READ_ONLY=1` and a lower-privilege role. Release management, pricing, and App Review submission require **App Manager** or **Admin**; Sales/Finance reports require **Finance**, **Sales**, or **Admin** plus `ASC_VENDOR_NUMBER`.

### 2. Run the Interactive Setup Wizard & Doctor

```bash
# Guided setup: validates your .p8 key, checks chmod 600, and prints client JSON
npx -y @gaurav-kr-pandey/appstore-connect-mcp init

# Verify ES256 JWT signing and live Apple API connectivity (read-only)
npx -y @gaurav-kr-pandey/appstore-connect-mcp doctor
```

### 3. Add to Your MCP Client

<details open>
<summary><strong>Antigravity / Claude Desktop / Cursor / Windsurf (<code>mcp.json</code>)</strong></summary>

```json
{
  "mcpServers": {
    "appstore-connect": {
      "command": "npx",
      "args": ["-y", "@gaurav-kr-pandey/appstore-connect-mcp"],
      "env": {
        "ASC_ISSUER_ID": "00000000-0000-0000-0000-000000000000",
        "ASC_KEY_ID": "XXXXXXXXXX",
        "ASC_PRIVATE_KEY_PATH": "~/path/to/AuthKey_XXXXXXXXXX.p8",
        "ASC_READ_ONLY": "1",
        "ASC_TOOLSETS": "audit,apps,versions,testflight,reviews,api"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Claude Code CLI</strong></summary>

```bash
claude mcp add appstore-connect \
  -e ASC_ISSUER_ID="00000000-0000-0000-0000-000000000000" \
  -e ASC_KEY_ID="XXXXXXXXXX" \
  -e ASC_PRIVATE_KEY_PATH="$HOME/path/to/AuthKey_XXXXXXXXXX.p8" \
  -e ASC_READ_ONLY="1" \
  -- npx -y @gaurav-kr-pandey/appstore-connect-mcp
```

</details>

<details>
<summary><strong>OpenAI Codex CLI (<code>~/.codex/config.toml</code>)</strong></summary>

```toml
[mcp_servers.appstore-connect]
command = "npx"
args = ["-y", "@gaurav-kr-pandey/appstore-connect-mcp"]

[mcp_servers.appstore-connect.env]
ASC_ISSUER_ID = "00000000-0000-0000-0000-000000000000"
ASC_KEY_ID = "XXXXXXXXXX"
ASC_PRIVATE_KEY_PATH = "/Users/you/path/to/AuthKey_XXXXXXXXXX.p8"
ASC_READ_ONLY = "1"
```

</details>

> **Want to enable write workflows?** Remove `"ASC_READ_ONLY": "1"` (or set `"ASC_READ_ONLY": "0"`). Every write tool supports `dryRun: true` previews, requires strict JSON boolean `confirm: true` + a non-empty `reason` logged to `~/.appstore/asc-mcp-audit.jsonl`, and enforces explicit secondary acknowledgements (`acknowledgeIrreversible`, `acknowledgeReplacesAll`, `acknowledgeWithdrawsReview`) on high-impact operations.

---

## Toolsets & Tool Catalog

To keep your LLM's context window fast and clean, all **69 tools** (zero dual-mode tools) are organized into **10 modular toolsets**. By default, `ASC_TOOLSETS` enables `audit,apps,versions,testflight,reviews,api` (**37 tools**, staying under a 40-tool context budget). Set `ASC_TOOLSETS=all` for all **69 tools**, or `ASC_READ_ONLY=1` to strictly expose only the **32 read-only tools**.

| Toolset      | Default | Read-Only Tools                                                                                                                                                                            | Guarded Write Tools (`confirm: true` + `reason`)                                                                                                                                                                                                                        |
| ------------ | :-----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `audit`      |   Yes   | `asc_doctor`, `asc_lint_metadata`, `asc_get_app_audit`, `asc_diff_local_metadata`                                                                                                          | —                                                                                                                                                                                                                                                                       |
| `apps`       |   Yes   | `asc_list_apps`, `asc_get_aso_catalog`                                                                                                                                                     | `asc_update_app_info`, `asc_update_app_tag_visibility`                                                                                                                                                                                                                  |
| `versions`   |   Yes   | `asc_list_versions`, `asc_get_version_details`                                                                                                                                             | `asc_create_version`, `asc_attach_build`, `asc_sync_version_localizations`, `asc_update_review_details`                                                                                                                                                                 |
| `testflight` |   Yes   | `asc_list_builds`, `asc_wait_for_build`, `asc_get_testflight_config`, `asc_get_encryption_declarations`                                                                                    | `asc_upload_build` _(API 4.1)_, `asc_update_testflight_metadata`, `asc_upsert_beta_group`, `asc_add_beta_tester`, `asc_remove_beta_tester`, `asc_assign_build_to_beta_group`, `asc_expire_build`                                                                        |
| `reviews`    |   Yes   | `asc_list_review_submissions`, `asc_get_portal_action_links`, `asc_prepare_resolution_reply`                                                                                               | `asc_create_and_submit_review` _(FR-03.6 gate)_, `asc_cancel_review_submission`, `asc_release_version`, `asc_set_phased_release`, `asc_execute_launch_cutover` _(fail-stop)_                                                                                            |
| `api`        |   Yes   | `asc_api_search`, `asc_api_describe`, `asc_api_get`                                                                                                                                        | `asc_api_mutate`                                                                                                                                                                                                                                                        |
| `media`      | Opt-in  | `asc_list_media`, `asc_get_asset_specs`                                                                                                                                                    | `asc_upload_media_asset` _(opaque RGB/MP4 validation)_, `asc_replace_media_slot`, `asc_reorder_media`, `asc_delete_media_asset`, `asc_set_preview_poster_frame`                                                                                                         |
| `iap`        | Opt-in  | `asc_list_iaps`, `asc_diagnose_iap_readiness`, `asc_list_iap_price_points`, `asc_list_promoted_iaps`                                                                                       | `asc_create_iap`, `asc_update_iap`, `asc_upsert_iap_localization`, `asc_set_iap_availability`, `asc_set_iap_price_schedule`, `asc_upload_iap_review_screenshot`, `asc_enable_iap_family_sharing` _(irreversible)_, `asc_upsert_promoted_iap`, `asc_delete_promoted_iap` |
| `pricing`    | Opt-in  | `asc_get_pricing_and_availability`, `asc_list_app_price_points`                                                                                                                            | `asc_update_app_price_schedule` _(whole replace)_                                                                                                                                                                                                                       |
| `growth`     | Opt-in  | `asc_list_customer_reviews` _(UGC-isolated)_, `asc_get_sales_report`, `asc_get_finance_report`, `asc_get_analytics_summary`, `asc_list_accessibility_declarations`, `asc_list_nominations` | `asc_reply_customer_review`, `asc_update_accessibility_declaration`, `asc_upsert_nomination`                                                                                                                                                                            |

### MCP Resources & Prompts

- **Resources**
  - `asc://policy/guidelines` — Active Apple App Review Policy guardrails (`5.2.5`, `5.2.1`, `2.3.7`, `3.1.1`), field limits, and loaded `.asc-policy.json`
  - `asc://spec/info` — Bundled Apple OpenAPI spec version (`v4.6.1`, 1,342 ops), active toolsets, and Apple API deprecation advisories (including early-2027 legacy IAP v1 deprecation)
- **Prompts (Slash Commands)**
  - `pre-release-audit` — Complete pre-submission compliance, build, IAP, and TestFlight audit
  - `aso-localization-review` — Multi-locale ASO keyword/char-budget & Guideline audit
  - `launch-cutover-plan` — Dry-run cutover checklist for coordinated pricing, Family Sharing, and manual release
  - `customer-review-triage` — Prompt-injection-safe customer review clustering and reply drafting
  - `rejection-triage` — Rejected submission inspection, pre-submission diagnostics, and Resolution Center reply drafting

---

## Project Policy Guardrails (`.asc-policy.json`)

Drop an optional `.asc-policy.json` in your app repository (or point `ASC_POLICY_CONFIG_PATH` to it) to enforce app-specific App Review and compatibility guardrails:

```json
{
  "$schema": "./node_modules/@gaurav-kr-pandey/appstore-connect-mcp/schemas/asc-policy.schema.json",
  "defaultAppId": "1234567890",
  "defaultPlatform": "MAC_OS",
  "minOsVersionFloor": "15.0",
  "canonicalBrandName": "MyApp Studio",
  "forbiddenBrandTypos": ["MyAp Studio"],
  "competitorKeywords": ["CompetitorA", "CompetitorB"],
  "allowedAppleTrademarks": [],
  "enforceGuideline525Trademarks": true,
  "enforceGuideline237NoPriceInMetadata": true,
  "requireManualReleaseBeforePriceCutover": true
}
```

Offline linting works immediately without Apple credentials:

> _"Lint my `locales.json` file with `asc_lint_metadata` before I upload anything to App Store Connect."_

---

## Security & Trust Architecture

Full details live in [SECURITY.md](SECURITY.md). Key invariants enforced by automated tests:

1. **Local-Only ES256 Signing:** Uses `jose` WebCrypto locally. Tokens expire after 15 minutes and auto-refresh at 12 minutes; private keys and JWTs are never logged or returned to LLMs.
2. **Dual-Layer Read-Only Mode (`ASC_READ_ONLY=1`):** Layer 1 omits every write tool at MCP registration; Layer 2 rejects non-GET requests inside `AscHttpClient` with `403 READ_ONLY_MODE` before signing a JWT or invoking `fetch`.
3. **Zero Dual-Mode Tools:** Every tool declares exact MCP `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) with a startup invariant asserting `isWrite === !annotations.readOnlyHint`.
4. **No Retry on Writes:** Transient `429`/`5xx`/network errors retry **only** on `GET`. `POST`/`PATCH`/`DELETE` never auto-retry to prevent duplicate submissions or double price schedules.
5. **Redirect & Cursor Hardening:** All authenticated requests use `redirect: "manual"` (blocking `3xx` Bearer leaks), and pagination cursors are origin-validated strictly against `api.appstoreconnect.apple.com`.
6. **Recursive Secret Redaction:** Automatically redacts `demoAccountPassword`, `secret`, PEM blocks, JWT triples, and `Authorization` headers across all tool responses, errors, and JSONL audit entries.
7. **Zero Telemetry:** No analytics, crash reporters, or third-party outbound hosts — only `https://api.appstoreconnect.apple.com` (plus Apple presigned report download URLs without ASC Bearer headers).

---

## Apple API Limitations (Transparent Portal Bridge)

Apple does not expose several App Store Connect web portal workflows in its public REST API. Rather than using brittle, ToS-violating private `/iris/` web scraping, this server reports these honestly and gives you exact deep links via `asc_get_portal_action_links`:

| Surface                                       | Apple Public API? | How This MCP Helps                                                                                                    |
| --------------------------------------------- | :---------------: | --------------------------------------------------------------------------------------------------------------------- |
| App Review Resolution Center messages/replies |        No         | `asc_list_review_submissions` + `asc_prepare_resolution_reply` drafts your reply and returns the exact submission URL |
| App Privacy Nutrition Label Publish State     |        No         | Highlighted in `asc_get_app_audit` with direct link to `/distribution/privacy`                                        |
| Agreements, Tax, and Banking                  |        No         | Highlighted in `asc_get_app_audit` with direct link to `/business`                                                    |
| Analytics Campaign Links                      |        No         | Direct link to Analytics Sources in `asc_get_portal_action_links`                                                     |
| Expedited App Review Requests                 |        No         | Direct link to Apple's Expedited Review form                                                                          |

---

## Environment Variables

See [.env.example](.env.example) for a complete template:

| Variable                 |    Required     | Default                                      | Description                                                  |
| ------------------------ | :-------------: | -------------------------------------------- | ------------------------------------------------------------ |
| `ASC_ISSUER_ID`          |  For live API   | —                                            | App Store Connect API Issuer UUID                            |
| `ASC_KEY_ID`             |  For live API   | —                                            | 10-character Key ID                                          |
| `ASC_PRIVATE_KEY_PATH`   | One of path/key | —                                            | Path to `.p8` file (`~` supported; `chmod 600` recommended)  |
| `ASC_PRIVATE_KEY`        | One of path/key | —                                            | Raw PKCS#8 PEM or Base64-encoded PEM (for CI/containers)     |
| `ASC_READ_ONLY`          |       No        | `0`                                          | Set `1` to enforce dual-layer read-only mode                 |
| `ASC_TOOLSETS`           |       No        | `audit,apps,versions,testflight,reviews,api` | Comma-separated toolsets or `all`                            |
| `ASC_DEFAULT_APP_ID`     |       No        | —                                            | Default numeric App ID so you don't repeat it                |
| `ASC_VENDOR_NUMBER`      |       No        | —                                            | Numeric Apple Vendor Number (only for Sales/Finance reports) |
| `ASC_POLICY_CONFIG_PATH` |       No        | `./.asc-policy.json`                         | Custom path to `.asc-policy.json`                            |
| `ASC_MAX_RESPONSE_CHARS` |       No        | `80000`                                      | Page-boundary response budget for paginated reads            |
| `ASC_AUDIT_LOG_PATH`     |       No        | `~/.appstore/asc-mcp-audit.jsonl`            | Append-only JSONL write audit log (`0600`)                   |
| `ASC_DEBUG`              |       No        | `0`                                          | Set `1` for redacted diagnostic logs on `stderr` only        |

---

## Development & Verification

```bash
git clone https://github.com/gaurav-kr-pandey/appstore-connect-mcp.git
cd appstore-connect-mcp
npm install

# Full verification gate (Biome lint, TypeScript strict, OpenAPI index, server.json, PII hygiene, build, Vitest + STDIO E2E)
npm run verify

# Test coverage report
npm run test:coverage

# Refresh Apple's official OpenAPI spec index when Apple ships a new API release
npm run update:openapi
```

## Roadmap

- **Phase 1 (`v0.1.0` — Complete):** Security-hardened foundation, 32 read-only tools + guarded OpenAPI v4.6.1 escape hatch (1,342 ops), Apple Review Policy & ASO Linter, one-call End-to-End Store Audit, MCP Resources & Prompts, `init`/`doctor` CLI, full STDIO E2E tests.
- **Phase 2 & 3 (`v0.2.0` — Current):** Full **69-tool** ship-loop implementation across all 10 toolsets: policy-guarded multi-locale sync, pure-JS PNG/JPEG alpha & MP4 duration validator, streaming chunked uploader (API 4.1 `.ipa`/`.pkg` build uploads, atomic media slot replacement, IAP review screenshots), API 4.4.1 IAP version submission bundling, `FR-03.6` Pre-Submission Policy Gate, and fail-stop Launch Cutover orchestrator.
- **Phase 4 (`v1.0.0` — Next):** Public GitHub launch, npm OIDC `--provenance` publish, Official MCP Registry (`io.github.gaurav-kr-pandey/appstore-connect-mcp`) & Glama listing, plus native API 4.5.1 App Asset Library placement helpers.

## License

MIT — see [LICENSE](LICENSE).
