// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { existsSync, readFileSync } from "node:fs";
import { loadConfig } from "../config.js";
import type { WriteAuditEntry } from "../security/write-gate.js";

/**
 * Displays recent entries from the local append-only JSONL write audit log
 * (`npx @gaurav-kr-pandey/appstore-connect-mcp audit-log [--limit 25] [--json]`).
 */
export function runAuditLogCli(argv: string[] = process.argv.slice(3)): number {
  const config = loadConfig();
  const asJson = argv.includes("--json");
  let limit = 25;
  const limitIdx = argv.indexOf("--limit");
  if (limitIdx >= 0 && argv[limitIdx + 1]) {
    const parsed = Number.parseInt(argv[limitIdx + 1] ?? "25", 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      limit = Math.min(parsed, 500);
    }
  }

  if (!existsSync(config.auditLogPath)) {
    if (asJson) {
      process.stdout.write(
        `${JSON.stringify({ auditLogPath: config.auditLogPath, totalEntries: 0, entries: [] }, null, 2)}\n`,
      );
    } else {
      console.log(`\nNo write audit log found yet at ${config.auditLogPath}.\n`);
    }
    return 0;
  }

  const lines = readFileSync(config.auditLogPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const entries: WriteAuditEntry[] = [];
  for (const line of lines) {
    try {
      entries.push(JSON.parse(line) as WriteAuditEntry);
    } catch {
      // Skip malformed line
    }
  }

  const recent = entries.slice(-limit);

  if (asJson) {
    process.stdout.write(
      `${JSON.stringify(
        {
          auditLogPath: config.auditLogPath,
          totalEntries: entries.length,
          shownEntries: recent.length,
          entries: recent,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  console.log(`\nApp Store Connect MCP — Write Audit Log (${config.auditLogPath})`);
  console.log(`Showing last ${recent.length} of ${entries.length} total entry/entries:\n`);
  for (const e of recent) {
    const tag = e.dryRun ? "DRY_RUN" : e.outcome.toUpperCase();
    console.log(
      `  [${e.ts}] [${tag}] ${e.tool} (${e.method} ${e.path}) — reason: "${e.reason}"${e.error ? ` | error: ${e.error}` : ""}`,
    );
  }
  console.log("");
  return 0;
}
