// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { AscTokenManager } from "../auth/jwt.js";
import { AscHttpClient, type JsonApiDocument, type JsonApiResource } from "../client/http.js";
import { expandHome, normalizePrivateKeyPem } from "../config.js";

/**
 * Interactive zero-config setup wizard (`npx @gaurav-kr-pandey/appstore-connect-mcp init`).
 * Copies the user's .p8 key to ~/.appstore/ with chmod 600, verifies live Apple auth,
 * and prints ready-to-paste MCP client snippets without silently mutating unknown configs.
 */
export async function runInitCli(): Promise<number> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("\nApp Store Connect MCP — Interactive Setup Wizard");
    console.log(
      "Generate an API key at: https://appstoreconnect.apple.com/access/integrations/api\n",
    );

    const rawKeyPath = (
      await rl.question("1. Path to your downloaded AuthKey_XXXXXXXXXX.p8 file: ")
    ).trim();
    if (!rawKeyPath) {
      console.error("Aborted: .p8 key path is required.");
      return 1;
    }
    const sourceKeyPath = expandHome(rawKeyPath);
    if (!existsSync(sourceKeyPath)) {
      console.error(`File not found: ${sourceKeyPath}`);
      return 1;
    }

    // Auto-detect 10-char Key ID from AuthKey_XXXXXXXXXX.p8
    const autoKeyId = basename(sourceKeyPath).match(/^AuthKey_([A-Z0-9]{10})\.p8$/i)?.[1] ?? "";
    const keyIdPrompt = autoKeyId
      ? `2. Key ID [detected: ${autoKeyId}]: `
      : "2. 10-character Key ID: ";
    const keyId = (await rl.question(keyIdPrompt)).trim() || autoKeyId;
    if (!keyId) {
      console.error("Aborted: Key ID is required.");
      return 1;
    }

    const issuerId = (await rl.question("3. Issuer ID (UUID from Keys page): ")).trim();
    if (!issuerId) {
      console.error("Aborted: Issuer ID is required.");
      return 1;
    }

    const vendorNumber = (
      await rl.question("4. Vendor Number (optional, press Enter to skip): ")
    ).trim();

    const readOnlyAns = (await rl.question("5. Start in read-only mode (ASC_READ_ONLY=1)? [Y/n]: "))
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
    const doc = await client.get<JsonApiDocument<JsonApiResource[]>>("/v1/apps", { limit: 3 });
    const count = Array.isArray(doc.data) ? doc.data.length : 0;
    console.log(`Verified! Authenticated successfully (found ${count} app sample).\n`);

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

    console.log(
      "Add this to your MCP client config (Antigravity, Claude Desktop, Cursor, or Windsurf):\n",
    );
    console.log(JSON.stringify(snippet, null, 2));
    console.log("\nOr for Claude Code:");
    console.log(
      `claude mcp add appstore-connect -e ASC_ISSUER_ID="${issuerId}" -e ASC_KEY_ID="${keyId}" -e ASC_PRIVATE_KEY_PATH="${destPath}" -e ASC_READ_ONLY=${readOnly ? "1" : "0"} -- npx -y @gaurav-kr-pandey/appstore-connect-mcp\n`,
    );
    return 0;
  } finally {
    rl.close();
  }
}
