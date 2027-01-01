# Setup & Troubleshooting Guide

This guide covers every common setup scenario, permission requirement, and edge case for `@gaurav-kr-pandey/appstore-connect-mcp`.

---

## Apple Team Keys vs. Individual Keys

App Store Connect offers **two** API key tabs under **Users and Access → Integrations → App Store Connect API**:

| Key Type                                                                                      | Supported? | Notes                                                                                                                                     |
| --------------------------------------------------------------------------------------------- | :--------: | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **Team Keys** _(recommended)_                                                                 |  **Yes**   | Has a 36-character **Issuer ID** UUID at the top of the page. Standard authentication path for `appstore-connect-mcp`.                    |
| **Individual Keys**                                                                           |     No     | Uses user-scoped JWTs without a team Issuer ID. Switch to the **Team Keys** tab instead.                                                  |
| **Apple Developer Portal `.p8` keys** _(APNs Push, Sign in with Apple, MusicKit, WeatherKit)_ |     No     | Even though those files are also named `AuthKey_XXXXXXXXXX.p8`, they cannot authenticate with App Store Connect API (`401 Unauthorized`). |

### Creating a Dedicated Local Team Key

1. Open [App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys](https://appstoreconnect.apple.com/access/integrations/api).
2. Click the blue **`+`** button next to **Active** _(keep any existing CI/CD keys untouched — Apple allows up to 50 active keys)_.
3. Name it `Local MCP Server`, select a role (see matrix below), and click **Generate**.
4. Copy the **Issuer ID** (36-char UUID at top of the table) and click **Download API Key** once.
   - **Apple's one-time download rule:** A `.p8` file can only be downloaded once when generated. If you have an older CI key whose `.p8` file is not on your Mac, create a new dedicated key rather than revoking your CI key.

---

## No Admin Access?

Only **Account Holders** and **Admins** can generate Team API Keys (and the Account Holder must click **Request Access** once on the Integrations page).

If you do not see the `+` button, send this ready-to-paste message to your Apple Developer Team Admin:

> Hi — could you generate a dedicated App Store Connect **Team API Key** for local release/ASO auditing with our MCP tool?
>
> - **Where:** App Store Connect → Users and Access → Integrations → App Store Connect API → **Team Keys** → `+`
> - **Name:** `Local MCP Audit (<your name>)`
> - **Role:** **App Manager** _(or **Admin** if Signing Inventory / Sales reports are needed)_
> - **Please share securely (1Password / encrypted DM):** the downloaded `AuthKey_XXXXXXXXXX.p8` file, the 10-char **Key ID**, and our team **Issuer ID** (UUID at top of the Team Keys page).
> - Note: I will run it locally with `ASC_READ_ONLY=1` so zero write calls are possible.

---

## Apple Key Roles and 403 Permissions

| Apple Team Key Role       | Store Audit & Metadata | Builds & TestFlight | App Review, IAPs & Pricing | Signing Inventory (`certs`/`profiles`) |      Sales & Finance Reports      |
| ------------------------- | :--------------------: | :-----------------: | :------------------------: | :------------------------------------: | :-------------------------------: |
| **Admin** _(recommended)_ |          Yes           |         Yes         |            Yes             |                  Yes                   | Yes _(needs `ASC_VENDOR_NUMBER`)_ |
| **App Manager**           |          Yes           |         Yes         |            Yes             |               No (`403`)               |            No (`403`)             |
| **Developer**             |        Limited         |         Yes         |         No (`403`)         |                  Yes                   |            No (`403`)             |
| **Finance / Sales**       |       No (`403`)       |     No (`403`)      |         No (`403`)         |               No (`403`)               | Yes _(needs `ASC_VENDOR_NUMBER`)_ |

> **Still getting `403 Forbidden` with an Admin or App Manager key?**
> Open **App Store Connect → Business → Agreements** and check if a new Apple Developer Program License Agreement or Paid Applications Schedule is awaiting acceptance. Apple blocks many REST endpoints with `403` until pending agreements are accepted.

---

## 401 Unauthorized or Wrong Key Type

If `init` or `doctor` returns `HTTP 401 Unauthorized`:

1. Confirm the `.p8` file came from **App Store Connect → Team Keys** (not Individual Keys and not Apple Developer Portal APNs/Push keys).
2. Confirm `ASC_ISSUER_ID` is the **36-character UUID** at the top of the Team Keys page — not your 10-character Team ID, Key ID, or numeric Vendor Number.
3. Confirm `ASC_KEY_ID` matches the exact 10 characters in `AuthKey_<KEY_ID>.p8` and the key has not been revoked.
4. Check your system clock: run `npx -y @gaurav-kr-pandey/appstore-connect-mcp doctor` — it automatically measures drift against Apple's HTTP `Date` header and flags skew `> 120 s`.

---

## macOS Downloads Permission or iCloud Stubs

- **macOS `EPERM` / `EACCES` scanning `~/Downloads`:**
  - Go to **System Settings → Privacy & Security → Files and Folders**, find your terminal app (Terminal, iTerm2, Ghostty, VS Code, Cursor), and enable **Downloads Folder**.
  - Or bypass folder scanning completely: drag and drop `AuthKey_XXXXXXXXXX.p8` directly from Finder into the `init` terminal prompt (quotes and escaped spaces are handled automatically).
- **iCloud Drive evicted file (`.AuthKey_XXXXXXXXXX.p8.icloud`):**
  - If macOS offloaded your `Desktop` or `Documents` folder to iCloud Drive, open Finder and click the cloud download icon next to the `.p8` file before running `init`.

---

## Client Config Write Errors

During `init`, automatic AI client configuration follows strict safety rules:

- **Never overwrites invalid JSON:** If an existing `mcp_config.json`, `mcp.json`, or `claude_desktop_config.json` contains a syntax error or comments, `init` leaves your file untouched and prints the exact snippet to paste manually.
- **Automatic `.bak` backup & `chmod 600`:** Before merging `mcpServers["appstore-connect"]`, `init` saves a `.bak` copy next to your config file and preserves every other configured MCP server.
- **Enterprise MDM / Read-Only Config (`EACCES`):** Run `init --no-auto-configure` to print the JSON / CLI snippet without writing client files.

---

## nvm / fnm / volta GUI PATH Fix (`spawn npx ENOENT`)

GUI AI apps on macOS (**Claude Desktop**, **Cursor**) do not always load `~/.zshrc` or `~/.bashrc`, so version managers (`nvm`, `fnm`, `volta`, `asdf`, `mise`) may not be on the GUI app's `PATH`.

If your client reports `spawn npx ENOENT`:

1. Find your exact `npx` path in Terminal:

   ```bash
   which npx
   ```
2. Replace `"command": "npx"` in your client config with that full path, for example:

   ```json
   "command": "<your-home>/.nvm/versions/node/v22.14.0/bin/npx"
   ```

   _(Running `npx -y @gaurav-kr-pandey/appstore-connect-mcp doctor` automatically detects version-managed Node and prints the exact path for your machine.)_

---

## Corporate Proxy, Firewall and Clock Skew

- **Corporate TLS inspection proxy (`UNABLE_TO_VERIFY_LEAF_SIGNATURE` / `SELF_SIGNED_CERT_IN_CHAIN`):**
  - Export your company's root CA PEM bundle and add `NODE_EXTRA_CA_CERTS` to both your shell and your MCP client `env` block:

    ```json
    "NODE_EXTRA_CA_CERTS": "/path/to/corporate-ca-bundle.pem"
    ```

- **Offline / Firewall (`ENOTFOUND`, `ECONNREFUSED`, `ETIMEDOUT`):**
  - Ensure outbound HTTPS access to `https://api.appstoreconnect.apple.com:443` is allowed.
  - Offline tools (`asc_lint_metadata`, `asc_api_search`, `asc_api_describe`, `asc_get_portal_action_links`) continue to work with zero network connectivity.
- **System Clock Skew (`> 5 min`):**
  - Enable automatic NTP sync in **System Settings → General → Date & Time** (macOS) or `timedatectl set-ntp true` (Linux).

---

## Troubleshooting

### Common Quick Checks

1. **Run `doctor` from any terminal (no shell env exports required):**

   ```bash
   npx -y @gaurav-kr-pandey/appstore-connect-mcp doctor
   ```

   `doctor` checks your shell environment first, and if unset, automatically inspects your configured Antigravity, Cursor, Claude Desktop, or Windsurf config to validate key permissions, ES256 signing, system clock drift, and live Apple connectivity.
2. **Write tools or Media / IAP / Pricing tools are hidden:**
   - Remove `"ASC_READ_ONLY": "1"` (or set `"0"`) to enable guarded writes (`dryRun` + `confirm: true` + `reason`).
   - Add `"ASC_TOOLSETS": "all"` to expose all 72 tools (default is 39 core tools to keep context lean).
3. **Rotating a key or uninstalling cleanly:**
   - To rotate keys: re-run `npx -y @gaurav-kr-pandey/appstore-connect-mcp init` and confirm updating your client config (a `.bak` backup is created automatically), then revoke the old key in App Store Connect.
   - To uninstall: delete the `"appstore-connect"` block from your client config and remove `~/.appstore/AuthKey_*.p8` (and optionally `~/.appstore/asc-mcp-audit.jsonl`).
