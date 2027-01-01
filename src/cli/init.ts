// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { AscTokenManager } from "../auth/jwt.js";
import { AscHttpClient, type JsonApiDocument, type JsonApiResource } from "../client/http.js";
import { expandHome, normalizePrivateKeyPem } from "../config.js";

/**
 * Normalizes paths pasted or dragged-and-dropped into macOS/Linux/Windows terminals
 * (strips wrapping single/double quotes and unescapes shell-escaped spaces).
 */
export function cleanCliPathInput(raw: string): string {
  let cleaned = raw.trim();
  if (
    (cleaned.startsWith("'") && cleaned.endsWith("'")) ||
    (cleaned.startsWith('"') && cleaned.endsWith('"'))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned.replace(/\\ /g, " ");
}

function detectExistingP8Key(): string | undefined {
  const candidates: Array<{ path: string; mtimeMs: number }> = [];
  for (const dir of [expandHome("~/Downloads"), expandHome("~/.appstore")]) {
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir)) {
        if (!/^AuthKey_[A-Z0-9]{10}\.p8$/i.test(entry)) continue;
        const full = join(dir, entry);
        try {
          const st = statSync(full);
          if (st.isFile()) {
            candidates.push({ path: full, mtimeMs: st.mtimeMs });
          }
        } catch {
          // Ignore unreadable entries
        }
      }
    } catch {
      // Ignore unreadable directories
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.path;
}

/**
 * Interactive zero-config setup wizard (`npx @gaurav-kr-pandey/appstore-connect-mcp init`).
 * Auto-detects downloaded AuthKey_*.p8 keys, copies to ~/.appstore/ with chmod 600,
 * verifies live Apple auth, and prints ready-to-paste MCP client snippets.
 */
export async function runInitCli(): Promise<number> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("\nApp Store Connect MCP — Interactive Setup Wizard");
    console.log(
      "Need an API key? Create a Team Key at:\n  https://appstoreconnect.apple.com/access/integrations/api\n",
    );

    const detectedKey = detectExistingP8Key();
    const pathPrompt = detectedKey
      ? `1. Path to your downloaded AuthKey_*.p8 file [detected: ${detectedKey}]: `
      : "1. Path to your downloaded AuthKey_XXXXXXXXXX.p8 file: ";
    const enteredPath = cleanCliPathInput(await rl.question(pathPrompt));
    const rawKeyPath = enteredPath || detectedKey || "";
    if (!rawKeyPath) {
      console.error("Aborted: .p8 key path is required.");
      return 1;
    }
    const sourceKeyPath = expandHome(rawKeyPath);
    if (!existsSync(sourceKeyPath)) {
      console.error(`File not found: ${sourceKeyPath}`);
      console.error("Tip: You can drag and drop your AuthKey_*.p8 file directly into this window.");
      return 1;
    }

    // Auto-detect 10-char Key ID from AuthKey_XXXXXXXXXX.p8
    const autoKeyId = basename(sourceKeyPath).match(/^AuthKey_([A-Z0-9]{10})\.p8$/i)?.[1] ?? "";
    const keyIdPrompt = autoKeyId
      ? `2. Key ID [detected: ${autoKeyId}]: `
      : "2. 10-character Key ID: ";
    const keyId = cleanCliPathInput(await rl.question(keyIdPrompt)) || autoKeyId;
    if (!keyId) {
      console.error("Aborted: Key ID is required.");
      return 1;
    }

    const issuerId = cleanCliPathInput(
      await rl.question("3. Issuer ID (UUID shown at top of Keys page): "),
    );
    if (!issuerId) {
      console.error("Aborted: Issuer ID is required.");
      return 1;
    }

    const vendorNumber = cleanCliPathInput(
      await rl.question("4. Vendor Number (optional, press Enter to skip): "),
    );

    const readOnlyAns = (
      await rl.question("5. Start safely in read-only mode (ASC_READ_ONLY=1)? [Y/n]: ")
    )
      .trim()
      .toLowerCase();
    const readOnly = readOnlyAns !== "n" && readOnlyAns !== "no";

    // Copy key into ~/.appstore/ with 0600 permissions
    const destDir = expandHome("~/.appstore");
    mkdirSync(destDir, { recursive: true, mode: 0o700 });
    const destPath = resolve(destDir, `AuthKey_${keyId}.p8`);
    if (sourceKeyPath !== destPath) {
      copyFileSync(sourceKeyPath, destPath);
    }
    if (process.platform !== "win32") {
      chmodSync(destDir, 0o700);
      chmodSync(destPath, 0o600);
    }
    console.log(`\nSaved key securely at ${destPath} (chmod 600).`);

    // Verify live Apple API authentication before printing client config
    const pem = normalizePrivateKeyPem(readFileSync(destPath, "utf8"));
    const tm = new AscTokenManager({
      issuerId,
      keyId,
      privateKeyPem: pem,
      privateKeySource: "file",
      privateKeyPath: destPath,
    });
    const baseUrl = (process.env.ASC_BASE_URL?.trim() || "https://api.appstoreconnect.apple.com")
      .replace(/\/+$/, "")
      .replace(/\/v\d+$/, "");
    const client = new AscHttpClient(tm, {
      baseUrl,
      readOnly: true,
    });

    console.log("Verifying authentication with Apple App Store Connect API...");
    try {
      const doc = await client.get<JsonApiDocument<JsonApiResource[]>>("/v1/apps", { limit: 3 });
      const count = Array.isArray(doc.data) ? doc.data.length : 0;
      console.log(`Verified! Authenticated successfully (found ${count} app sample).\n`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`\nAuthentication check failed: ${msg}`);
      console.error("Double-check that:");
      console.error("  - Your Issuer ID matches the UUID at the top of the Team Keys page");
      console.error("  - Your 10-character Key ID matches the downloaded AuthKey_*.p8 file");
      console.error("  - The key has not been revoked in App Store Connect");
      return 1;
    }

    const envBlock: Record<string, string> = {
      ASC_ISSUER_ID: issuerId,
      ASC_KEY_ID: keyId,
      ASC_PRIVATE_KEY_PATH: destPath,
      ASC_READ_ONLY: readOnly ? "1" : "0",
    };
    if (vendorNumber) envBlock.ASC_VENDOR_NUMBER = vendorNumber;

    const snippet = {
      mcpServers: {
        "appstore-connect": {
          command: "npx",
          args: ["-y", "@gaurav-kr-pandey/appstore-connect-mcp"],
          env: envBlock,
        },
      },
    };

    console.log("Next step: Paste this into your AI client config and restart your session:");
    console.log("  - Antigravity:    ~/.gemini/config/mcp_config.json");
    console.log("  - Cursor:         ~/.cursor/mcp.json");
    console.log(
      "  - Claude Desktop: ~/Library/Application Support/Claude/claude_desktop_config.json\n",
    );
    console.log(JSON.stringify(snippet, null, 2));
    console.log("\nOr for Claude Code CLI:");
    console.log(
      `claude mcp add appstore-connect -e ASC_ISSUER_ID="${issuerId}" -e ASC_KEY_ID="${keyId}" -e ASC_PRIVATE_KEY_PATH="${destPath}" -e ASC_READ_ONLY=${readOnly ? "1" : "0"} -- npx -y @gaurav-kr-pandey/appstore-connect-mcp\n`,
    );
    return 0;
  } finally {
    rl.close();
  }
}
