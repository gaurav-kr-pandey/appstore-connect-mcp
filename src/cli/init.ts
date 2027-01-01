// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { chmodSync, copyFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { AscTokenManager } from "../auth/jwt.js";
import { expandHome } from "../config.js";
import {
  APPLE_API_KEYS_URL,
  canOpenBrowser,
  cleanCliPathInput,
  type DiscoveredKey,
  DOCS_TROUBLESHOOTING_URL,
  detectMcpClients,
  detectVersionManagedNode,
  discoverP8Keys,
  formatRelativeAge,
  ISSUER_UUID_REGEX,
  inspectKeyPath,
  installBundledSkill,
  isAbortError,
  KEY_ID_REGEX,
  openBrowserUrl,
  probeAppleAuthWithClock,
  readClientAppStoreConfig,
  startDownloadsWatcher,
  writeClientConfigSafely,
} from "./setup-helpers.js";

function printDownloadGuide(): void {
  console.log("\nQuick 4-step guide on Apple App Store Connect:");
  console.log("  1. On the 'Team Keys' tab (NOT Individual Keys), click the blue '+' button.");
  console.log("     (Only Account Holders / Admins can create Team Keys; if you lack access,");
  console.log(
    `      see the admin request template at ${DOCS_TROUBLESHOOTING_URL}#no-admin-access)`,
  );
  console.log("  2. Name it (e.g. 'Local MCP Server') and choose role:");
  console.log("     - Admin: full read-only audits including Signing Inventory & Sales/Finance");
  console.log("     - App Manager: builds, TestFlight, ASO, media, IAPs, pricing, and releases");
  console.log(
    "  3. Click 'Generate', then click 'Download API Key' (Apple allows 1 download only).",
  );
  console.log("  4. Copy the 'Issuer ID' (36-char UUID at the top of the Team Keys table).\n");
}

async function waitForDownloadedOrManualPath(
  rl: Interface,
  existingFiles: Set<string>,
): Promise<string> {
  const ac = new AbortController();
  let detectedPath: string | undefined;
  let reminderTimer: ReturnType<typeof setTimeout> | undefined;

  const watcher = startDownloadsWatcher({
    existingFiles,
    startedAtMs: Date.now() - 5_000,
    onDetected(key) {
      detectedPath = key.path;
      console.log(`\nDetected new key in ~/Downloads: ${key.filename} (Key ID: ${key.keyId})!`);
      ac.abort();
    },
    onPermissionDenied(code) {
      console.log(
        `\nNote: macOS blocked automatic ~/Downloads watching (${code}). Grant Terminal access under`,
      );
      console.log("  System Settings -> Privacy & Security -> Files and Folders -> Downloads,");
      console.log("  or simply drag and drop AuthKey_*.p8 into this terminal window below.");
    },
  });

  reminderTimer = setTimeout(() => {
    if (!detectedPath) {
      console.log(
        "\nStill waiting for ~/Downloads/AuthKey_*.p8... If your browser saves elsewhere, drag the file here or paste its path.",
      );
    }
  }, 45_000);

  try {
    const manual = await rl.question(
      "Watching ~/Downloads for AuthKey_*.p8 (or paste/drag file path anytime): ",
      { signal: ac.signal },
    );
    return cleanCliPathInput(manual);
  } catch (err) {
    if (detectedPath) {
      return detectedPath;
    }
    throw err;
  } finally {
    watcher.stop();
    if (reminderTimer) clearTimeout(reminderTimer);
  }
}

async function selectKeyFile(
  rl: Interface,
  options: { noBrowser: boolean },
): Promise<{ resolvedPath: string; autoKeyId?: string; pem: string } | null> {
  const discovery = discoverP8Keys();

  for (const blocked of discovery.permissionBlockedDirs) {
    console.log(
      `Note: Could not auto-scan ${blocked.label} (${blocked.code}). To enable auto-detection on macOS, allow`,
    );
    console.log(
      `  your terminal under System Settings -> Privacy & Security -> Files and Folders -> ${blocked.label}.`,
    );
    console.log("  (You can still drag and drop your AuthKey_*.p8 file directly below.)\n");
  }

  let candidatePath: string | undefined;

  if (discovery.keys.length > 0) {
    console.log(`Found ${discovery.keys.length} AuthKey_*.p8 file(s) on your machine:`);
    discovery.keys.forEach((k: DiscoveredKey, idx: number) => {
      console.log(
        `  [${idx + 1}] ${k.filename} (${k.locationLabel}, ${formatRelativeAge(k.mtimeMs)})`,
      );
    });
    console.log("  [N] Create & download a new Team API Key in browser");
    console.log("  [P] Enter or drag-and-drop a different file path\n");

    const choice = (await rl.question("1. Choose key [1]: ")).trim();
    if (choice === "" || /^\d+$/.test(choice)) {
      const idx = choice === "" ? 0 : Number.parseInt(choice, 10) - 1;
      const picked = discovery.keys[idx];
      if (picked) {
        candidatePath = picked.path;
      } else {
        console.error(`Invalid selection '${choice}'. Falling back to manual file path.`);
      }
    } else if (choice.toLowerCase() === "n") {
      candidatePath = await launchBrowserAndWait(
        rl,
        new Set(discovery.keys.map((k) => k.path)),
        options.noBrowser,
      );
    } else if (choice.toLowerCase() !== "p") {
      // User pasted or dragged a path directly into prompt 1
      candidatePath = cleanCliPathInput(choice);
    }
  } else {
    const browserCheck = canOpenBrowser();
    if (!options.noBrowser && browserCheck.canOpen) {
      const openAns = (
        await rl.question(
          "No AuthKey_*.p8 found in ~/Downloads or ~/.appstore.\nOpen App Store Connect API Keys page in your browser? [Y/n]: ",
        )
      )
        .trim()
        .toLowerCase();
      if (openAns !== "n" && openAns !== "no") {
        candidatePath = await launchBrowserAndWait(rl, new Set(), false);
      }
    }
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    const rawPath =
      candidatePath ??
      cleanCliPathInput(
        await rl.question("1. Path to your downloaded AuthKey_XXXXXXXXXX.p8 file: "),
      );
    candidatePath = undefined;

    if (rawPath.toLowerCase() === "open") {
      candidatePath = await launchBrowserAndWait(rl, new Set(), options.noBrowser);
      continue;
    }

    const inspection = inspectKeyPath(rawPath);
    if (inspection.ok && inspection.resolvedPath && inspection.pem) {
      return {
        resolvedPath: inspection.resolvedPath,
        autoKeyId: inspection.autoKeyId,
        pem: inspection.pem,
      };
    }

    if (inspection.isDirectoryWithKeys && inspection.isDirectoryWithKeys.length > 0) {
      const firstKey = inspection.isDirectoryWithKeys[0];
      if (firstKey) {
        const useAns = (
          await rl.question(`Found '${firstKey.filename}' inside that folder. Use it? [Y/n]: `)
        )
          .trim()
          .toLowerCase();
        if (useAns !== "n" && useAns !== "no") {
          candidatePath = firstKey.path;
          attempt--;
          continue;
        }
      }
    }

    console.error(`\n[ERROR] ${inspection.errorTitle ?? "Invalid key file"}`);
    if (inspection.errorDetail) console.error(`  ${inspection.errorDetail}`);
    if (inspection.remediation) console.error(`  Fix: ${inspection.remediation}`);
    if (inspection.docAnchor) {
      console.error(`  Docs: ${DOCS_TROUBLESHOOTING_URL}#${inspection.docAnchor}`);
    }
    if (attempt < 3) {
      console.error(`  Please try again (${3 - attempt} attempt(s) remaining).\n`);
    }
  }

  console.error("\nAborted: could not load a valid AuthKey_*.p8 file.");
  return null;
}

async function launchBrowserAndWait(
  rl: Interface,
  existingFiles: Set<string>,
  noBrowser: boolean,
): Promise<string> {
  printDownloadGuide();
  const browserCheck = canOpenBrowser();
  if (!noBrowser && browserCheck.canOpen) {
    const res = await openBrowserUrl(APPLE_API_KEYS_URL);
    if (res.opened) {
      console.log(`Opened ${APPLE_API_KEYS_URL} in your browser.`);
    } else {
      console.log(`Could not open browser automatically (${res.error ?? "unknown error"}).`);
      console.log(`Please open manually: ${APPLE_API_KEYS_URL}`);
    }
  } else {
    console.log(`Open in your browser: ${APPLE_API_KEYS_URL}`);
  }
  return waitForDownloadedOrManualPath(rl, existingFiles);
}

/**
 * Interactive guided setup wizard (`npx -y @gaurav-kr-pandey/appstore-connect-mcp init`).
 * Flags:
 *   --no-browser         Do not launch the system browser automatically
 *   --no-auto-configure  Print client snippets only without offering to write client configs
 */
export async function runInitCli(argv: string[] = process.argv.slice(3)): Promise<number> {
  const noBrowser = argv.includes("--no-browser");
  const noAutoConfigure = argv.includes("--no-auto-configure");

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("\nApp Store Connect MCP — Guided Setup Wizard");
    console.log(`Apple Team Keys page: ${APPLE_API_KEYS_URL}\n`);

    // Step 1: Locate & validate .p8 file
    const keySelection = await selectKeyFile(rl, { noBrowser });
    if (!keySelection) return 1;

    // Step 2: Key ID (auto-detected from filename)
    const keyIdPrompt = keySelection.autoKeyId
      ? `2. Key ID [detected: ${keySelection.autoKeyId}]: `
      : "2. 10-character Key ID: ";
    let keyId = "";
    for (let attempt = 1; attempt <= 3; attempt++) {
      const entered = cleanCliPathInput(await rl.question(keyIdPrompt));
      const candidate = (entered || keySelection.autoKeyId || "").toUpperCase();
      if (KEY_ID_REGEX.test(candidate)) {
        keyId = candidate;
        break;
      }
      console.error(
        `[ERROR] Expected a 10-character alphanumeric Key ID (e.g. AB12CD34EF), got '${candidate || "(empty)"}'.`,
      );
      if (attempt === 3) {
        console.error("Aborted: valid 10-character Key ID is required.");
        return 1;
      }
    }

    // Step 3: Issuer ID (36-char UUID) with 3 friendly retries
    let issuerId = "";
    for (let attempt = 1; attempt <= 3; attempt++) {
      const candidate = cleanCliPathInput(
        await rl.question("3. Issuer ID (UUID from top of Team Keys page): "),
      );
      if (ISSUER_UUID_REGEX.test(candidate)) {
        issuerId = candidate;
        break;
      }
      console.error(
        `[ERROR] '${candidate || "(empty)"}' is not a valid 36-character Issuer UUID (expected format: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).`,
      );
      console.error(
        "  Tip: Copy the Issuer ID shown at the TOP of the Team Keys table — not your 10-char Team ID or Key ID.",
      );
      if (attempt === 3) {
        console.error("Aborted: valid Issuer ID UUID is required.");
        return 1;
      }
    }

    // Step 4: Optional Vendor Number
    const vendorNumber = cleanCliPathInput(
      await rl.question("4. Vendor Number (optional, press Enter to skip): "),
    );

    // Step 5: Safety mode (Read-Only vs Guarded Writes)
    const readOnlyAns = (
      await rl.question("5. Start safely in read-only mode (ASC_READ_ONLY=1)? [Y/n]: ")
    )
      .trim()
      .toLowerCase();
    const readOnly = readOnlyAns !== "n" && readOnlyAns !== "no";

    // Save .p8 securely into ~/.appstore/ with 0600 permissions (graceful fallback if unwritable)
    let finalKeyPath = keySelection.resolvedPath;
    const destDir = expandHome("~/.appstore");
    const destPath = resolve(destDir, `AuthKey_${keyId}.p8`);
    try {
      mkdirSync(destDir, { recursive: true, mode: 0o700 });
      if (keySelection.resolvedPath !== destPath) {
        copyFileSync(keySelection.resolvedPath, destPath);
      }
      if (process.platform !== "win32") {
        try {
          chmodSync(destDir, 0o700);
          chmodSync(destPath, 0o600);
        } catch (chmodErr) {
          console.warn(
            `Note: Could not apply chmod 600 on ${destPath} (${chmodErr instanceof Error ? chmodErr.message : String(chmodErr)}).`,
          );
        }
      }
      finalKeyPath = destPath;
      console.log(`\nSaved key securely at ${finalKeyPath} (chmod 600).`);
    } catch (fsErr) {
      const msg = fsErr instanceof Error ? fsErr.message : String(fsErr);
      console.warn(
        `\nNote: Could not copy key to ${destPath} (${msg}). Using your existing key path in place: ${finalKeyPath}`,
      );
      if (process.platform !== "win32") {
        console.warn(`  Make sure permissions are restricted: chmod 600 "${finalKeyPath}"`);
      }
    }

    // Verify live Apple API authentication + system clock skew
    const tm = new AscTokenManager({
      issuerId,
      keyId,
      privateKeyPem: keySelection.pem,
      privateKeySource: "file",
      privateKeyPath: finalKeyPath,
    });
    const baseUrl = (process.env.ASC_BASE_URL?.trim() || "https://api.appstoreconnect.apple.com")
      .replace(/\/+$/, "")
      .replace(/\/v\d+$/, "");

    console.log("Verifying ES256 authentication with Apple App Store Connect API...");
    const probe = await probeAppleAuthWithClock(baseUrl, tm);

    if (probe.clockSkew && probe.clockSkew.status !== "ok" && probe.clockSkew.message) {
      console.warn(`[WARN] ${probe.clockSkew.message}`);
    }

    if (!probe.ok) {
      const diag = probe.error;
      if (diag?.isRoleForbidden) {
        console.warn(`\n[WARN] ${diag.summary}`);
        for (const step of diag.steps) console.warn(`  - ${step}`);
        console.warn(
          `  Docs: ${DOCS_TROUBLESHOOTING_URL}#${diag.docAnchor}\n  Continuing setup since Apple recognized your key...\n`,
        );
      } else {
        console.error(`\n[FAIL] ${diag?.summary ?? "Authentication check failed."}`);
        for (const step of diag?.steps ?? []) {
          console.error(`  - ${step}`);
        }
        console.error(
          `  Docs: ${DOCS_TROUBLESHOOTING_URL}#${diag?.docAnchor ?? "troubleshooting"}\n`,
        );
        return 1;
      }
    } else if (probe.apps.length === 0) {
      console.log(
        "Verified! Authenticated with Apple (0 apps returned — new account or app-scoped key).\n",
      );
    } else {
      console.log(`Verified! Authenticated with Apple (found ${probe.apps.length} app sample).\n`);
    }

    // Optional interactive enhancements (skipped automatically when piped in legacy 5-answer scripts)
    let defaultBundleId: string | undefined;
    let toolsetsValue: string | undefined;
    const isInteractiveTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);

    if (isInteractiveTty && probe.apps.length > 0) {
      const primary = probe.apps[0];
      if (probe.apps.length === 1 && primary?.bundleId) {
        const pinAns = (
          await rl.question(
            `6. Pin '${primary.name}' (${primary.bundleId}) as your default app? [Y/n]: `,
          )
        )
          .trim()
          .toLowerCase();
        if (pinAns !== "n" && pinAns !== "no") {
          defaultBundleId = primary.bundleId;
        }
      } else if (probe.apps.length > 1) {
        console.log("Apps found on your account:");
        probe.apps.forEach((a, i) => {
          console.log(`  [${i + 1}] ${a.name} (${a.bundleId || a.id})`);
        });
        const pickAns = (
          await rl.question("6. Pin a default app by number (or press Enter to skip): ")
        ).trim();
        if (/^\d+$/.test(pickAns)) {
          const picked = probe.apps[Number.parseInt(pickAns, 10) - 1];
          if (picked?.bundleId) defaultBundleId = picked.bundleId;
        }
      }
    }

    if (isInteractiveTty) {
      const tsAns = (
        await rl.question(
          "Toolsets: [1] Core 39 tools (recommended, fast context)  [2] All 72 tools (adds Media/IAP/Pricing/Sales) [1]: ",
        )
      ).trim();
      if (tsAns === "2" || tsAns.toLowerCase() === "all") {
        toolsetsValue = "all";
      }
    }

    const envBlock: Record<string, string> = {
      ASC_ISSUER_ID: issuerId,
      ASC_KEY_ID: keyId,
      ASC_PRIVATE_KEY_PATH: finalKeyPath,
      ASC_READ_ONLY: readOnly ? "1" : "0",
    };
    if (toolsetsValue) envBlock.ASC_TOOLSETS = toolsetsValue;
    if (defaultBundleId) envBlock.ASC_DEFAULT_BUNDLE_ID = defaultBundleId;
    if (vendorNumber) envBlock.ASC_VENDOR_NUMBER = vendorNumber;

    const serverEntry = {
      command: "npx",
      args: ["-y", "@gaurav-kr-pandey/appstore-connect-mcp"],
      env: envBlock,
    };

    const configuredNames: string[] = [];

    // Safe opt-in AI client auto-configuration (only on interactive TTY unless disabled)
    if (isInteractiveTty && !noAutoConfigure) {
      const jsonClients = detectMcpClients().filter(
        (c) => c.kind === "json" && c.detected && c.configPath,
      );
      if (jsonClients.length > 0) {
        console.log("\nDetected AI clients on this machine:");
        jsonClients.forEach((c, idx) => {
          const cur = c.configPath ? readClientAppStoreConfig(c.configPath) : undefined;
          const note = cur?.parseError
            ? " [invalid JSON — will not overwrite]"
            : cur?.hasAppStoreConnect
              ? ` [already has appstore-connect; ${cur.otherServerCount} other server(s)]`
              : cur?.exists
                ? ` [${cur.otherServerCount} existing server(s) will be preserved]`
                : " [new config file]";
          console.log(`  [${idx + 1}] ${c.name} (${c.configPath})${note}`);
        });
        const writeAns = (
          await rl.question(
            "\nAuto-configure detected client(s)? Enter 'all', numbers like '1,2', or 'n' to skip [all]: ",
          )
        )
          .trim()
          .toLowerCase();

        const selected =
          writeAns === "n" || writeAns === "no"
            ? []
            : writeAns === "" || writeAns === "all" || writeAns === "y" || writeAns === "yes"
              ? jsonClients
              : writeAns
                  .split(",")
                  .map((s) => Number.parseInt(s.trim(), 10) - 1)
                  .map((i) => jsonClients[i])
                  .filter((c): c is NonNullable<typeof c> => Boolean(c));

        for (const client of selected) {
          if (!client.configPath) continue;
          const result = writeClientConfigSafely(client.configPath, serverEntry);
          if (result.ok) {
            configuredNames.push(client.name);
            console.log(
              `  [OK] Configured ${client.name} at ${client.configPath}${result.backupPath ? ` (backup: ${result.backupPath})` : ""}`,
            );
          } else {
            console.error(`  [SKIP] ${result.error}`);
          }
        }
      }

      // Optional bundled SKILL.md installation for detected skill-capable agents
      const skillTargets = detectMcpClients().filter((c) => c.detected && c.skillDir);
      if (skillTargets.length > 0) {
        const skillAns = (
          await rl.question(
            `\nInstall bundled App Store Connect workflow skill (SKILL.md) for ${skillTargets.map((c) => c.name).join(" & ")}? [Y/n]: `,
          )
        )
          .trim()
          .toLowerCase();
        if (skillAns !== "n" && skillAns !== "no") {
          for (const target of skillTargets) {
            if (!target.skillDir) continue;
            const res = installBundledSkill(target.skillDir);
            if (res.ok) {
              console.log(`  [OK] Installed SKILL.md at ${res.installedPath}`);
            } else {
              console.error(`  [WARN] ${res.error}`);
            }
          }
        }
      }
    }

    // Check nvm/fnm/volta GUI PATH trap (EC-18)
    const managedNode = detectVersionManagedNode();
    if (managedNode.managed && managedNode.resolvedNpxPath) {
      console.log(
        `\n[TIP] Detected Node managed by ${managedNode.manager}. If Claude Desktop or Cursor reports 'spawn npx ENOENT',`,
      );
      console.log(`      replace "command": "npx" with: "${managedNode.resolvedNpxPath}"`);
    }

    const snippet = {
      mcpServers: {
        "appstore-connect": serverEntry,
      },
    };

    if (configuredNames.length > 0) {
      console.log(`\nSetup complete! Configured: ${configuredNames.join(", ")}.`);
      console.log("Restart your AI client (start a new session) and try:");
      console.log('  "Run asc_doctor and then run asc_get_app_audit on my app."\n');
    } else {
      console.log("\nNext step: Paste this into your AI client config and restart your session:");
      console.log("  - Antigravity:    ~/.gemini/config/mcp_config.json");
      console.log("  - Cursor:         ~/.cursor/mcp.json");
      console.log(
        "  - Claude Desktop: ~/Library/Application Support/Claude/claude_desktop_config.json\n",
      );
      console.log(JSON.stringify(snippet, null, 2));
      console.log("\nOr for Claude Code CLI:");
      console.log(
        `claude mcp add appstore-connect -e ASC_ISSUER_ID="${issuerId}" -e ASC_KEY_ID="${keyId}" -e ASC_PRIVATE_KEY_PATH="${finalKeyPath}" -e ASC_READ_ONLY=${readOnly ? "1" : "0"} -- npx -y @gaurav-kr-pandey/appstore-connect-mcp\n`,
      );
    }

    return 0;
  } catch (err) {
    if (isAbortError(err)) {
      console.log("\nSetup cancelled. No client configs were modified.");
      return 130;
    }
    const diag = diagnoseAuthOrNetworkErrorSafe(err);
    console.error(`\n[ERROR] Setup failed: ${diag}`);
    console.error(`Docs: ${DOCS_TROUBLESHOOTING_URL}\n`);
    return 1;
  } finally {
    rl.close();
  }
}

function diagnoseAuthOrNetworkErrorSafe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
