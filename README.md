# App Store Connect MCP Server

[![CI](https://github.com/gaurav-kr-pandey/appstore-connect-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/gaurav-kr-pandey/appstore-connect-mcp/actions/workflows/ci.yml)
[![CodeQL](https://github.com/gaurav-kr-pandey/appstore-connect-mcp/actions/workflows/codeql.yml/badge.svg)](https://github.com/gaurav-kr-pandey/appstore-connect-mcp/actions/workflows/codeql.yml)
[![npm version](https://img.shields.io/npm/v/%40gaurav-kr-pandey%2Fappstore-connect-mcp.svg)](https://www.npmjs.com/package/@gaurav-kr-pandey/appstore-connect-mcp)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.gaurav--kr--pandey%2Fappstore--connect--mcp-purple.svg)](https://registry.modelcontextprotocol.io/?q=io.github.gaurav-kr-pandey%2Fappstore-connect-mcp)
[![Glama Score](https://glama.ai/mcp/servers/gaurav-kr-pandey/appstore-connect-mcp/badges/score.svg)](https://glama.ai/mcp/servers/gaurav-kr-pandey/appstore-connect-mcp)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Coverage (OpenSSF Gold)](https://img.shields.io/badge/coverage-95.4%25%20stmts%20%7C%2080.4%25%20branches-brightgreen.svg)](docs/ACCEPTANCE_AND_RELIABILITY.md)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](package.json)
[![Apple ASC OpenAPI v4.6.1](https://img.shields.io/badge/Apple%20ASC%20OpenAPI-v4.6.1%20(1%2C342%20ops)-black.svg)](src/openapi/schema-index.json)
[![Zero Telemetry](https://img.shields.io/badge/telemetry-none-success.svg)](SECURITY.md)

[![Install in Cursor](https://img.shields.io/badge/Cursor-Install%20MCP%20Server-000000?logo=cursor&logoColor=white)](https://cursor.com/en/install-mcp?name=appstore-connect&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBnYXVyYXYta3ItcGFuZGV5L2FwcHN0b3JlLWNvbm5lY3QtbWNwIl0sImVudiI6eyJBU0NfSVNTVUVSX0lEIjoiIiwiQVNDX0tFWV9JRCI6IiIsIkFTQ19QUklWQVRFX0tFWV9QQVRIIjoiIiwiQVNDX1JFQURfT05MWSI6IjEifX0%3D)
[![Install in VS Code](https://img.shields.io/badge/VS%20Code-Install%20MCP%20Server-0098FF?logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect/mcp/install?name=appstore-connect&config=%7B%22type%22%3A%22stdio%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40gaurav-kr-pandey%2Fappstore-connect-mcp%22%5D%2C%22env%22%3A%7B%22ASC_ISSUER_ID%22%3A%22%24%7Binput%3AascIssuerId%7D%22%2C%22ASC_KEY_ID%22%3A%22%24%7Binput%3AascKeyId%7D%22%2C%22ASC_PRIVATE_KEY_PATH%22%3A%22%24%7Binput%3AascPrivateKeyPath%7D%22%2C%22ASC_READ_ONLY%22%3A%221%22%7D%7D)

**A security-hardened, policy-aware, zero-telemetry Model Context Protocol (MCP) server for Apple's official App Store Connect API (v1–v4.6.1).**

Built for iOS, macOS, iPadOS, tvOS, and visionOS engineering teams who want AI assistants (**Antigravity, Claude Code, Claude Desktop, Cursor, Windsurf, VS Code, OpenAI Codex**) to audit releases, catch App Review rejections **before** submission, inspect signing/diagnostic health, sync multi-locale ASO copy, upload builds/screenshots/previews, manage IAPs/subscriptions/TestFlight/pricing, and reach all **1,342 official Apple REST endpoints** — without risking accidental launches, leaked `.p8` keys, phone-home telemetry, or indirect prompt-injection attacks.

![App Store Connect MCP Server Demo](https://raw.githubusercontent.com/gaurav-kr-pandey/appstore-connect-mcp/main/docs/demo.svg)

---

## Try in 10 Seconds (Zero Apple Keys Required)

Not ready to connect your Apple `.p8` API key yet? You can test the server locally right now with **zero credentials** — offline Apple Review linting (`asc_lint_metadata`), Apple OpenAPI `v4.6.1` endpoint search (`asc_api_search` / `asc_api_describe` across 1,342 operations), and MCP Resources work completely offline:

```bash
# Inspect tools, policy linter, and OpenAPI v4.6.1 index locally with zero credentials
npx -y @modelcontextprotocol/inspector --cli \
  npx -y @gaurav-kr-pandey/appstore-connect-mcp \
  --method tools/call --tool-name asc_lint_metadata \
  --tool-arg 'locales=[{"locale":"en-US","name":"Mac Focus Pro","subtitle":"Free No Subscription Timer","keywords":"mac, focus, free"}]'
```

When you are ready to connect your App Store Connect account, start with **`ASC_READ_ONLY=1`** (hides all 41 write tools **and** refuses every non-`GET` HTTP request before JWT signing).

---

## 60-Second Setup (1 Command)

### Step 1 — Run the Guided Setup Wizard (`init`)

```bash
npx -y @gaurav-kr-pandey/appstore-connect-mcp init
```

The wizard guides you end-to-end with zero manual JSON editing:

- **Finds or downloads your `.p8` key:** Scans `~/Downloads` & `~/.appstore` (with a numbered picker if you have multiple keys), or opens [App Store Connect Team Keys](https://appstoreconnect.apple.com/access/integrations/api) in your browser and **auto-picks `AuthKey_*.p8` the moment it finishes downloading** _(Finder drag-and-drop also works; pass `--no-browser` over SSH/CI)_.
- **Locks down security & tests live auth:** Auto-extracts your 10-char Key ID, validates your 36-char Issuer UUID, copies the key to `~/.appstore/AuthKey_XXXXXXXXXX.p8` with **`chmod 600`**, checks system clock drift, and verifies live ES256 authentication with Apple.
- **Auto-configures your AI client & workflow skill:** Safely detects **Antigravity**, **Cursor**, **Claude Desktop**, **Windsurf**, and **Claude Code**, creates a `.bak` backup, merges only `"appstore-connect"` (preserving every other MCP server, `chmod 600`), lets you pin a default app + pick Core (39) vs All (76) tools, and installs [`SKILL.md`](skills/appstore-connect/SKILL.md).

### Step 2 — Verify & Run Your First Audit

Verify anytime from your terminal — `doctor` automatically inspects your shell env **or** your local AI client config:

```bash
npx -y @gaurav-kr-pandey/appstore-connect-mcp doctor
```

Then restart your AI client (start a new session) and ask:

> _"Run `asc_doctor` and then run `asc_get_app_audit` on my app."_

---

### Manual Setup (Optional — If You Prefer Configuring by Hand)

<details>
<summary><strong>Manual Step-by-Step Key Download & Client Config Snippets (Antigravity, Cursor, Claude Code, Claude Desktop, VS Code, Windsurf, Codex)</strong></summary>

1. Open **[App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys](https://appstoreconnect.apple.com/access/integrations/api)**, click **`+`**, choose **Admin** _(for full audits including Signing Inventory & Sales/Finance)_ or **App Manager**, click **Generate**, copy your **Issuer ID**, and download `AuthKey_XXXXXXXXXX.p8` _(Apple allows 1 download per key; keep existing CI keys untouched)_.
2. Lock down permissions:

   ```bash
   mkdir -p ~/.appstore && chmod 700 ~/.appstore
   mv ~/Downloads/AuthKey_XXXXXXXXXX.p8 ~/.appstore/AuthKey_XXXXXXXXXX.p8
   chmod 600 ~/.appstore/AuthKey_XXXXXXXXXX.p8
   ```
3. Add `"appstore-connect"` to your client config:

| AI Client          | Config File Location                                                      |
| ------------------ | ------------------------------------------------------------------------- |
| **Antigravity**    | `~/.gemini/config/mcp_config.json` _(recommended: `chmod 600`)_           |
| **Cursor**         | `~/.cursor/mcp.json` _(or click the **Install in Cursor** badge above)_   |
| **Claude Desktop** | `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) |
| **Claude Code**    | Run `claude mcp add ...` below                                            |
| **VS Code**        | `.vscode/mcp.json` _(or click the **Install in VS Code** badge above)_    |
| **Windsurf**       | `~/.codeium/windsurf/mcp_config.json`                                     |
| **OpenAI Codex**   | `~/.codex/config.toml`                                                    |

**Antigravity / Cursor / Windsurf / Claude Desktop (JSON):**

```json
{
  "mcpServers": {
    "appstore-connect": {
      "command": "npx",
      "args": ["-y", "@gaurav-kr-pandey/appstore-connect-mcp"],
      "env": {
        "ASC_ISSUER_ID": "00000000-0000-0000-0000-000000000000",
        "ASC_KEY_ID": "XXXXXXXXXX",
        "ASC_PRIVATE_KEY_PATH": "~/.appstore/AuthKey_XXXXXXXXXX.p8",
        "ASC_READ_ONLY": "1"
      }
    }
  }
}
```

**Claude Code CLI:**

```bash
claude mcp add appstore-connect \
  -e ASC_ISSUER_ID="00000000-0000-0000-0000-000000000000" \
  -e ASC_KEY_ID="XXXXXXXXXX" \
  -e ASC_PRIVATE_KEY_PATH="$HOME/.appstore/AuthKey_XXXXXXXXXX.p8" \
  -e ASC_READ_ONLY="1" \
  -- npx -y @gaurav-kr-pandey/appstore-connect-mcp
```

**VS Code / GitHub Copilot (`.vscode/mcp.json`):**

```json
{
  "servers": {
    "appstore-connect": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@gaurav-kr-pandey/appstore-connect-mcp"],
      "env": {
        "ASC_ISSUER_ID": "${input:ascIssuerId}",
        "ASC_KEY_ID": "${input:ascKeyId}",
        "ASC_PRIVATE_KEY_PATH": "~/.appstore/AuthKey_XXXXXXXXXX.p8",
        "ASC_READ_ONLY": "1"
      }
    }
  }
}
```

**OpenAI Codex CLI (`~/.codex/config.toml`):**

```toml
[mcp_servers.appstore-connect]
command = "npx"
args = ["-y", "@gaurav-kr-pandey/appstore-connect-mcp"]

[mcp_servers.appstore-connect.env]
ASC_ISSUER_ID = "00000000-0000-0000-0000-000000000000"
ASC_KEY_ID = "XXXXXXXXXX"
ASC_PRIVATE_KEY_PATH = "~/.appstore/AuthKey_XXXXXXXXXX.p8"
ASC_READ_ONLY = "1"
```

**Manual Agent Skill Install (`SKILL.md`):**

```bash
mkdir -p ~/.gemini/config/skills/appstore-connect
curl -fsSL https://raw.githubusercontent.com/gaurav-kr-pandey/appstore-connect-mcp/main/skills/appstore-connect/SKILL.md \
  -o ~/.gemini/config/skills/appstore-connect/SKILL.md
```

</details>

#### Understanding the 2 Key Settings (Plain English)

- **Read-Only vs. Write Mode (`ASC_READ_ONLY`):**
  - `"1"` _(recommended to start)_ — Hides all 41 write tools **and** blocks any non-`GET` request inside the HTTP client. Safe for everyday audits.
  - `"0"` _(or remove the line)_ — Enables guarded writes. Every write still supports `dryRun: true` previews, requires explicit boolean `confirm: true` + `reason`, and logs to `~/.appstore/asc-mcp-audit.jsonl` (view anytime with `npx -y @gaurav-kr-pandey/appstore-connect-mcp audit-log`).
- **Default Tools vs. All Tools (`ASC_TOOLSETS`):**
  - Default loads **39 core ship-loop tools** (`audit,apps,versions,testflight,reviews,api`) to keep your AI fast and under a 40-tool context budget.
  - Add `"ASC_TOOLSETS": "all"` to expose all **76 tools** (adds Media, IAPs/Subscriptions, Pricing, Customer Reviews, and Sales/Finance).

#### Quick Troubleshooting

| Symptom                                                                        | Likely Cause & Fix                                                                                                                                                                                               |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401 Unauthorized` from Apple                                                  | Confirm you used **Team Keys** (not Individual Keys or APNs Push `.p8`), Issuer ID is the 36-char UUID at top of Team Keys, and run `npx -y @gaurav-kr-pandey/appstore-connect-mcp doctor` to check clock drift. |
| `spawn npx ENOENT` in Claude Desktop / Cursor                                  | Common on macOS with `nvm`/`fnm`/`volta`. Run `doctor` to print your exact absolute `npx` path and use it as `"command"`.                                                                                        |
| Write tools or IAP/Media tools not visible                                     | Remove `"ASC_READ_ONLY": "1"` for writes; add `"ASC_TOOLSETS": "all"` for Media, IAP, Pricing, and Growth.                                                                                                       |
| No Admin access, macOS Downloads `EPERM`, corporate TLS proxy, or key rotation | See full **[Setup & Troubleshooting Guide](docs/SETUP_AND_TROUBLESHOOTING.md)** (includes a copy-paste Team Admin request template).                                                                             |

---

## Try These Prompts Immediately

- _"Run `asc_get_app_audit` on my app and list any Guideline 5.2.5 / 2.3.7, `minimumOsVersion`, IAP, or TestFlight blockers."_
- _"Check `asc_get_signing_inventory` and `asc_get_build_diagnostics` for any expired profiles (`ITMS-90889`), expiring certs, or hang signatures."_
- _"Lint my local `locales.json` with `asc_lint_metadata` before syncing anything to App Store Connect."_ _(Works offline without credentials!)_
- _"Preview a `dryRun` sync of `locales.json` onto my next editable version using `asc_sync_version_localizations`."_
- _"Prepare a fail-stop `dryRun` launch cutover plan with `asc_execute_launch_cutover` before we flip pricing and release live."_
- _"Triage our latest 1–3 star customer reviews safely with `asc_list_customer_reviews` and draft calm developer replies."_

---

## Architecture at a Glance

```mermaid
flowchart LR
    Client["AI Client<br/>(Claude / Cursor / Antigravity / VS Code / Codex)"]
    subgraph Server["@gaurav-kr-pandey/appstore-connect-mcp (Local STDIO · Zero Telemetry)"]
        Router["Toolset Router<br/>(39 default / 76 total tools<br/>+ 2 Resources + 5 Prompts)"]
        Policy["Apple Review & ASO Linter<br/>(5.2.5 · 5.2.1 · 2.3.7 · .asc-policy.json)"]
        Gate["Defense-in-Depth Write Gate<br/>(ASC_READ_ONLY · dryRun · confirm+reason<br/>0600 JSONL Audit Log · Redactor)"]
        UGC["UGC Prompt-Injection Shield<br/>(Customer Reviews Envelope)"]
        OpenAPI["Bundled OpenAPI v4.6.1 Index<br/>(1,342 Spec-Validated Operations)"]
        HTTP["ES256 JWT (jose WebCrypto)<br/>+ Rate-Limited HTTP & Chunked TLS Uploader"]
    end
    Apple["Apple App Store Connect REST API<br/>(api.appstoreconnect.apple.com)"]

    Client <-->|"JSON-RPC 2.0 (stdout only)"| Router
    Router --> Policy
    Router --> Gate
    Router --> UGC
    Router --> OpenAPI
    Policy --> HTTP
    Gate --> HTTP
    OpenAPI --> HTTP
    HTTP <-->|"HTTPS · redirect: manual"| Apple
```

---

## Why Teams Choose This MCP Server

| Capability                                        | What You Get                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Apple Review Policy & ASO Linter**              | Offline + live lint rules for **Guideline 5.2.5** (Apple trademarks in Name/Subtitle), **Guideline 5.2.1** (competitor keywords), **Guideline 2.3.7** (multilingual prices/`free`/`trial`/`no subscription` outside Description), character limits (`30/30/100/170/4000`), duplicate keywords, and custom `.asc-policy.json` rules.                                                             |
| **One-Call End-to-End Store & Signing Audits**    | `asc_get_app_audit` checks App Info, Categories, Versions, `buildBundles` (`minimumOsVersion` regressions like `26.5 > 15.0`), export compliance, `MISSING_METADATA` IAPs, TestFlight placeholder copy, hidden stale demo credentials, Accessibility labels, and live metadata lint in one call — complemented by `asc_get_signing_inventory` (`ITMS-90889`) and `asc_get_build_diagnostics`.   |
| **Defense-in-Depth Write Safety**                 | Dual-layer `ASC_READ_ONLY=1` (omits all 41 write tools **and** blocks non-GET/PUT in `AscHttpClient` before JWT signing), zero dual-mode tools, recursive secret redaction (`demoAccountPassword`, PEMs, certs/profiles, JWTs), `redirect: "manual"`, zero auto-retries on writes, strict JSON boolean `confirm: true` + `reason`, secondary irreversible acks, and `0600` JSONL audit logging. |
| **Fail-Stop Launch Cutover**                      | `asc_execute_launch_cutover` verifies `PENDING_DEVELOPER_RELEASE` and approved IAPs, optionally enables Family Sharing and replaces App Price Schedules, verifies the live price against Apple, and **halts before releasing** if any check fails.                                                                                                                                              |
| **Indirect Prompt-Injection Defense**             | App Store customer reviews (`asc_list_customer_reviews`) are wrapped in an explicit `untrustedExternalContent` envelope separating external user text from agent instructions.                                                                                                                                                                                                                  |
| **Pure-JS Media & API 4.1 Build Uploader**        | Zero native C++ addons (3 runtime deps: `@modelcontextprotocol/sdk`, `jose`, `zod`): parses PNG/JPEG headers locally to reject alpha channels before upload, walks full-file ISO BMFF `moov`/`mvhd` boxes for 15–30s durations, and streams MD5+SHA-256 chunked `PUT` uploads for `.ipa`/`.pkg` builds, screenshots, previews, and IAP review screenshots with `notifications/progress`.        |
| **Full Official Apple OpenAPI v4.6.1 Coverage**   | **76 curated tools** across 10 modular toolsets (**39** loaded by default under a 40-tool context budget) **plus** a spec-validated OpenAPI escape hatch (`asc_api_search`, `asc_api_describe`, `asc_api_get`, `asc_api_mutate`) indexing all **1,342 official Apple endpoints** (API 4.1 `buildBundles`, 4.4.1 `inAppPurchaseVersions` & `subscriptionVersions`, 4.5.1 `appAssetLibraries`).   |
| **100% Official Apple REST API & Zero Telemetry** | Zero undocumented web scraping, zero headless browsers, **zero phone-home analytics or telemetry**. Portal-only Apple surfaces are bridged cleanly via deep links (`asc_get_portal_action_links`) and reply drafts (`asc_prepare_resolution_reply`).                                                                                                                                            |

---

## Ecosystem Comparison

| Feature / Property                                   | `@gaurav-kr-pandey/appstore-connect-mcp`     | Multi-Profile Servers (e.g. `Heimdall`)   | Modular Escape-Hatch Servers             | Legacy CRUD / Raw OpenAPI Codegen Servers |
| ---------------------------------------------------- | -------------------------------------------- | ----------------------------------------- | ---------------------------------------- | ----------------------------------------- |
| **Apple OpenAPI Spec Coverage**                      | **v4.6.1 (1,342 operations)**                | ~1,040 generated endpoints (14 configs)   | ~1,303 endpoints                         | Partial CRUD (15–35) or 247–1,216 raw ops |
| **Default Context Footprint**                        | **39 workflow tools (`<= 40` budget)**       | 14 separate server profiles / 790 tools   | Toolset-filtered                         | Often dumps 200–1,200+ schemas at once    |
| **Telemetry / Phone-Home Analytics**                 | **None (100% Zero Telemetry)**               | Default-on Google Analytics (opt-out env) | None                                     | Varies                                    |
| **Offline Apple Review Policy Linter (5.2.5/2.3.7)** | **Built-in + `.asc-policy.json`**            | Separate external CLI package             | No                                       | No                                        |
| **One-Call Store Audit + Fail-Stop Launch Cutover**  | **Built-in (`asc_get_app_audit` + cutover)** | Separate workflow composition             | No                                       | No                                        |
| **Dual-Layer `ASC_READ_ONLY` + `confirm`/`dryRun`**  | **Yes + `0600` JSONL audit log**             | macOS dialog / profile split + audit log  | `ASC_READ_ONLY` only (no `confirm` gate) | Rarely                                    |
| **Customer Review Prompt-Injection Isolation**       | **Built-in (`untrustedExternalContent`)**    | No                                        | No                                       | No                                        |
| **Pure-JS PNG Alpha / MP4 Duration Pre-Validation**  | **Zero native addons (Node 20/22/24)**       | Upload tools without policy pre-lint      | Basic or none                            | Native `sharp` C++ addon or none          |
| **MCP Resources, Prompts & Bundled `SKILL.md`**      | **2 Resources + 5 Prompts + `SKILL.md`**     | `skills/` only (no Resources/Prompts)     | Tools only                               | Tools only                                |
| **Official MCP Registry + Apache-2.0 Patent Grant**  | **Published (`server.json`) · Apache-2.0**   | MIT                                       | MIT                                      | MIT / Unlicensed                          |

---

## Toolsets & Tool Catalog (76 Tools, Zero Dual-Mode Tools)

By default, `ASC_TOOLSETS` enables `audit,apps,versions,testflight,reviews,api` (**39 tools**, keeping your LLM's context window fast and under the 40-tool budget). Set `ASC_TOOLSETS=all` for all **76 tools**, or `ASC_READ_ONLY=1` to strictly expose only the **35 read-only tools**.

| Toolset      | Default | Read-Only Tools (`readOnlyHint: true`)                                                                                                                                                     | Guarded Write Tools (`confirm: true` + `reason`)                                                                                                                                                                                                                                                                                                                       |
| ------------ | :-----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `audit`      |   Yes   | `asc_doctor`, `asc_lint_metadata`, `asc_get_app_audit`, `asc_diff_local_metadata`                                                                                                          | —                                                                                                                                                                                                                                                                                                                                                                      |
| `apps`       |   Yes   | `asc_list_apps`, `asc_get_aso_catalog`, `asc_get_signing_inventory`                                                                                                                        | `asc_update_app_info`, `asc_update_app_tag_visibility`                                                                                                                                                                                                                                                                                                                 |
| `versions`   |   Yes   | `asc_list_versions`, `asc_get_version_details`                                                                                                                                             | `asc_create_version`, `asc_attach_build`, `asc_sync_version_localizations`, `asc_update_review_details`                                                                                                                                                                                                                                                                |
| `testflight` |   Yes   | `asc_list_builds`, `asc_wait_for_build`, `asc_get_testflight_config`, `asc_get_encryption_declarations`, `asc_get_build_diagnostics`                                                       | `asc_upload_build` _(API 4.1)_, `asc_update_testflight_metadata`, `asc_upsert_beta_group`, `asc_add_beta_tester`, `asc_remove_beta_tester`, `asc_assign_build_to_beta_group`, `asc_expire_build`                                                                                                                                                                       |
| `reviews`    |   Yes   | `asc_list_review_submissions`, `asc_get_portal_action_links`, `asc_prepare_resolution_reply`                                                                                               | `asc_create_and_submit_review` _(FR-03.6 gate)_, `asc_cancel_review_submission`, `asc_release_version`, `asc_set_phased_release`, `asc_execute_launch_cutover` _(fail-stop)_                                                                                                                                                                                           |
| `api`        |   Yes   | `asc_api_search`, `asc_api_describe`, `asc_api_get`                                                                                                                                        | `asc_api_mutate`                                                                                                                                                                                                                                                                                                                                                       |
| `media`      | Opt-in  | `asc_list_media`, `asc_get_asset_specs`                                                                                                                                                    | `asc_upload_media_asset` _(opaque RGB/MP4 check)_, `asc_replace_media_slot`, `asc_reorder_media`, `asc_delete_media_asset`, `asc_set_preview_poster_frame`                                                                                                                                                                                                             |
| `iap`        | Opt-in  | `asc_list_iaps`, `asc_list_subscriptions`, `asc_diagnose_iap_readiness`, `asc_list_iap_price_points`, `asc_list_promoted_iaps`                                                             | `asc_create_iap`, `asc_update_iap`, `asc_upsert_iap_localization`, `asc_sync_iap_localizations`, `asc_set_iap_availability`, `asc_set_iap_price_schedule`, `asc_upload_iap_review_screenshot`, `asc_upload_iap_promotional_image`, `asc_enable_iap_family_sharing` _(irreversible)_, `asc_upsert_promoted_iap`, `asc_delete_promoted_iap`, `asc_reorder_promoted_iaps` |
| `pricing`    | Opt-in  | `asc_get_pricing_and_availability`, `asc_list_app_price_points`                                                                                                                            | `asc_update_app_price_schedule` _(whole replace)_                                                                                                                                                                                                                                                                                                                      |
| `growth`     | Opt-in  | `asc_list_customer_reviews` _(UGC-isolated)_, `asc_get_sales_report`, `asc_get_finance_report`, `asc_get_analytics_summary`, `asc_list_accessibility_declarations`, `asc_list_nominations` | `asc_reply_customer_review`, `asc_update_accessibility_declaration`, `asc_upsert_nomination`, `asc_create_analytics_report_request`                                                                                                                                                                                                                                    |

### MCP Resources & Prompts

- **Resources**
  - `asc://policy/guidelines` — Active Apple App Review Policy guardrails (`5.2.5`, `5.2.1`, `2.3.7`, `3.1.1`), field limits, and loaded `.asc-policy.json`
  - `asc://spec/info` — Bundled Apple OpenAPI spec version (`v4.6.1`, 1,342 ops), active toolsets, and Apple API deprecation advisories (including early-2027 legacy IAP v1 deprecation)
- **Prompts (Slash Commands)**
  - `pre-release-audit` · `aso-localization-review` · `launch-cutover-plan` · `customer-review-triage` · `rejection-triage`

---

## Project Policy Guardrails (`.asc-policy.json`)

Copy [`.asc-policy.example.json`](.asc-policy.example.json) to `.asc-policy.json` in your app repository (or set `ASC_POLICY_CONFIG_PATH`) to enforce app-specific App Review and OS compatibility guardrails:

```json
{
  "$schema": "https://raw.githubusercontent.com/gaurav-kr-pandey/appstore-connect-mcp/main/schemas/asc-policy.schema.json",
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

---

## Security & Trust Architecture

Full threat model and disclosure policy: [SECURITY.md](SECURITY.md). Strict quantitative SLOs, 7-layer testing protocol, and OpenSSF Gold reliability gates: [docs/ACCEPTANCE_AND_RELIABILITY.md](docs/ACCEPTANCE_AND_RELIABILITY.md).

- **Local-Only ES256 Signing:** `jose` WebCrypto locally; 15-min token TTL, 12-min proactive refresh; `.p8` key never leaves your host.
- **Dual-Layer Read-Only Mode (`ASC_READ_ONLY=1`):** Omits all 41 write tools at registration **and** throws `403 READ_ONLY_MODE` in `AscHttpClient` before JWT signing or network I/O.
- **Strict STDIO Transport Hygiene:** Zero `console.log()` in server runtime (enforced by Biome `noConsole`); `stdout` carries MCP JSON-RPC frames exclusively and all diagnostics go to `stderr`.
- **No Auto-Retries on Writes:** `429`/`5xx`/network retries run strictly on `GET`; `POST`/`PATCH`/`DELETE`/`PUT` never auto-retry.
- **No Redirect Leaks & Origin-Pinned Cursors:** `redirect: "manual"` on all requests; pagination cursors validated strictly against `https://api.appstoreconnect.apple.com`.
- **Official MCP Registry & SLSA Provenance:** Published on the Official MCP Registry as `io.github.gaurav-kr-pandey/appstore-connect-mcp` ([`server.json`](server.json)) with SHA-pinned GitHub Actions CI across Node 20/22/24, CodeQL SAST, and OIDC Trusted Publishing.

---

## Apple API Limitations (Transparent Portal Bridge)

Apple does not expose several web-portal workflows via its public REST API. Rather than using ToS-violating web scraping, this server reports them honestly and provides exact deep links via `asc_get_portal_action_links`:

| Surface                                       | Apple Public API? | How This MCP Helps                                                                                                    |
| --------------------------------------------- | :---------------: | --------------------------------------------------------------------------------------------------------------------- |
| App Review Resolution Center messages/replies |        No         | `asc_list_review_submissions` + `asc_prepare_resolution_reply` drafts your reply and returns the exact submission URL |
| App Privacy Nutrition Label Publish State     |        No         | Flagged in `asc_get_app_audit` with direct link to `/distribution/privacy`                                            |
| Agreements, Tax, and Banking                  |        No         | Flagged in `asc_get_app_audit` with direct link to `/business`                                                        |
| Analytics Campaign Links                      |        No         | Direct link to Analytics Sources in `asc_get_portal_action_links`                                                     |
| Expedited App Review Requests                 |        No         | Direct link to Apple's Expedited Review form                                                                          |

---

## Environment Variables

See [.env.example](.env.example) for a full template:

| Variable                      |    Required     | Default                                      | Description                                                               |
| ----------------------------- | :-------------: | -------------------------------------------- | ------------------------------------------------------------------------- |
| `ASC_ISSUER_ID`               |  For live API   | —                                            | App Store Connect API Issuer UUID                                         |
| `ASC_KEY_ID`                  |  For live API   | —                                            | 10-character Key ID                                                       |
| `ASC_PRIVATE_KEY_PATH`        | One of path/key | —                                            | Path to `.p8` file (`~` supported; `chmod 600` recommended)               |
| `ASC_PRIVATE_KEY`             | One of path/key | —                                            | Raw PKCS#8 PEM or Base64-encoded PEM (for CI/containers)                  |
| `ASC_READ_ONLY`               |       No        | `0`                                          | Set `1` to enforce dual-layer read-only mode                              |
| `ASC_TOOLSETS`                |       No        | `audit,apps,versions,testflight,reviews,api` | Comma-separated toolsets or `all`                                         |
| `ASC_DEFAULT_APP_ID`          |       No        | —                                            | Default numeric App ID                                                    |
| `ASC_DEFAULT_BUNDLE_ID`       |       No        | —                                            | Default Bundle ID (auto-resolved and cached to App ID)                    |
| `ASC_VENDOR_NUMBER`           |       No        | —                                            | Numeric Apple Vendor Number (Sales/Finance reports only)                  |
| `ASC_POLICY_CONFIG_PATH`      |       No        | `./.asc-policy.json`                         | Custom path to `.asc-policy.json`                                         |
| `ASC_MAX_RESPONSE_CHARS`      |       No        | `80000`                                      | Page-boundary response budget for paginated reads                         |
| `ASC_MAX_REQUESTS_PER_MINUTE` |       No        | `120`                                        | Client-side 60s burst limit (`10`–`600`; paired with `X-Rate-Limit` pace) |
| `ASC_AUDIT_LOG_PATH`          |       No        | `~/.appstore/asc-mcp-audit.jsonl`            | Append-only JSONL write audit log (`0600`)                                |
| `ASC_DEBUG`                   |       No        | `0`                                          | Set `1` for redacted diagnostic logs on `stderr` only                     |

---

## Development, Testing & Official MCP Inspector

```bash
git clone https://github.com/gaurav-kr-pandey/appstore-connect-mcp.git
cd appstore-connect-mcp
npm install

# Full verification gate (Biome lint, TypeScript strict, OpenAPI index, server.json, PII/git hygiene, build, OpenSSF Gold 90/80 coverage, 50x SRE soak + 500 MiB memory gate, clean-room .tgz pack gate)
npm run verify

# Automated Official MCP Inspector CLI conformance suite (tools, resources, prompts, offline linter)
npm run test:inspector

# Standalone SRE 50x zero-flake soak, p95/p99 latency & 500 MiB streaming memory benchmark
npm run test:reliability

# Standalone clean-room production tarball (.tgz) smoke test
npm run test:pack

# Opt-in live read-only smoke test against your own Apple App Store Connect account (all 35 read-only tools)
ASC_LIVE_TEST=1 npm run test:live-readonly

# Launch interactive Official MCP Inspector UI
npx @modelcontextprotocol/inspector node dist/index.js

# Refresh Apple's official OpenAPI spec index when Apple ships a new API release
npm run update:openapi
```

> **Inspect Online on Glama:** You can also browse all 76 tool schemas, view the live server quality score, and test the server online via [Glama MCP Directory & Inspector](https://glama.ai/mcp/servers/gaurav-kr-pandey/appstore-connect-mcp).

---

## License, Attribution & Trademarks

- **Code License:** Licensed under the **Apache License, Version 2.0** — see [LICENSE](LICENSE).
- **Mandatory Attribution:** All redistributions and derivative works must retain [LICENSE](LICENSE) and [NOTICE](NOTICE) in compliance with Apache-2.0 Section 4.
- **Trademarks & Forks:** This license does not grant trademark or brand rights — see [TRADEMARK.md](TRADEMARK.md). Forks must choose a distinct project/package name and must not imply affiliation with the original author.
- **Apple Notice:** Apple, App Store, App Store Connect, TestFlight, Mac, macOS, iOS, iPadOS, tvOS, visionOS, and StoreKit are trademarks of Apple Inc. This project is an independent open-source tool and is not affiliated with or endorsed by Apple Inc.
