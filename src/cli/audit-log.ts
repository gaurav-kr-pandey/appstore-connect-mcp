// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { existsSync, readFileSync } from "node:fs";
import { expandHome } from "../config.js";
import type { WriteAuditEntry } from "../security/write-gate.js";

/**
 * Displays recent entries from the local append-only JSONL write audit log
 * (`npx @gaurav-kr-pandey/appstore-connect-mcp audit-log [--limit 25] [--json]`).
 * Reads ASC_AUDIT_LOG_PATH directly so unrelated env typos (e.g. ASC_TOOLSETS) never block auditing.
 */
export function runAuditLogCli(argv: string[] = process.argv.slice(3)): number {
  const auditLogPath = process.env.ASC_AUDIT_LOG_PATH?.trim()
    ? expandHome(process.env.ASC_AUDIT_LOG_PATH)
    : expandHome("~/.appstore/asc-mcp-audit.jsonl");

  const asJson = argv.includes("--json");
  let limit = 25;
  const limitIdx = argv.indexOf("--limit");
  if (limitIdx >= 0 && argv[limitIdx + 1]) {
    const parsed = Number.parseInt(argv[limitIdx + 1] ?? "25", 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      limit = Math.min(parsed, 500);
    }
  }

  if (!existsSync(auditLogPath)) {
    if (asJson) {
      process.stdout.write(
        `${JSON.stringify({ auditLogPath, totalEntries: 0, entries: [] }, null, 2)}\n`,
      );
    } else {
      console.log(`\nNo write audit log found yet at ${auditLogPath}.\n`);
    }
    return 0;
  }

  let raw: string;
  try {
    raw = readFileSync(auditLogPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`\n[ERROR] Cannot read audit log at ${auditLogPath}: ${msg}`);
    if (process.platform !== "win32") {
      console.error(`Fix permissions with: chmod 600 "${auditLogPath}"\n`);
    }
    return 1;
  }

  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Parse backwards from the end so large historical logs only JSON.parse the requested tail window
  const recentReversed: WriteAuditEntry[] = [];
  let malformedTailCount = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    if (recentReversed.length < limit) {
      try {
        recentReversed.push(JSON.parse(line) as WriteAuditEntry);
      } catch {
        malformedTailCount += 1;
      }
    }
  }
  const recent = recentReversed.reverse();
  const totalEntries = Math.max(recent.length, lines.length - malformedTailCount);

  if (asJson) {
    process.stdout.write(
      `${JSON.stringify(
        {
          auditLogPath,
          totalEntries,
          shownEntries: recent.length,
          entries: recent,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  console.log(`\nApp Store Connect MCP — Write Audit Log (${auditLogPath})`);
  console.log(`Showing last ${recent.length} of ${totalEntries} total entry/entries:\n`);
  for (const e of recent) {
    const tag = e.dryRun ? "DRY_RUN" : e.outcome.toUpperCase();
    console.log(
      `  [${e.ts}] [${tag}] ${e.tool} (${e.method} ${e.path}) — reason: "${e.reason}"${e.error ? ` | error: ${e.error}` : ""}`,
    );
  }
  console.log("");
  return 0;
}
