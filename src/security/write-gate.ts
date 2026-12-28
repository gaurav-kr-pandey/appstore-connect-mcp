// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { closeSync, fchmodSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { redactSecrets, redactString } from "./redactor.js";

/**
 * Enforces strict JSON boolean `confirm: true` + non-empty `reason` for every write tool (NFR-02.3).
 */
export function requireWriteConfirm(args: { confirm: unknown; reason?: unknown }): string {
  if (args.confirm !== true) {
    throw new Error(
      "Write blocked: explicit JSON boolean 'confirm: true' is required (strings like 'true' or numbers like 1 are rejected). Pass 'dryRun: true' first to preview changes safely.",
    );
  }
  const reason = typeof args.reason === "string" ? args.reason.trim() : "";
  if (reason.length < 3) {
    throw new Error(
      "Write blocked: a clear non-empty 'reason' (at least 3 characters) explaining why this mutation is being performed is required for the audit log.",
    );
  }
  return redactString(reason);
}

/**
 * Enforces an explicit secondary acknowledgement for irreversible or whole-replace actions (NFR-02.4).
 */
export function requireExplicitAck(flag: unknown, flagName: string, consequence: string): void {
  if (flag !== true) {
    throw new Error(
      `Action blocked: requires explicit '${flagName}: true'. Consequence: ${consequence}`,
    );
  }
}

export interface WriteAuditEntry {
  ts: string;
  tool: string;
  method: string;
  path: string;
  resourceId?: string;
  dryRun: boolean;
  reason: string;
  outcome: "ok" | "dry_run" | "blocked" | "error";
  httpStatus?: number;
  error?: string;
}

export class WriteAuditLogger {
  constructor(private readonly filePath: string) {}

  log(entry: Omit<WriteAuditEntry, "ts">): void {
    const safeEntry = redactSecrets<WriteAuditEntry>({
      ts: new Date().toISOString(),
      ...entry,
    });
    const line = `${JSON.stringify(safeEntry)}\n`;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
      const fd = openSync(this.filePath, "a", 0o600);
      try {
        if (process.platform !== "win32") {
          try {
            fchmodSync(fd, 0o600);
          } catch {
            // Best-effort permission tightening on open descriptor
          }
        }
        writeSync(fd, line, undefined, "utf8");
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[appstore-connect-mcp] Unable to write audit log (${this.filePath}): ${msg}`);
    }
  }
}

/**
 * Runs a guarded write mutation with uniform dryRun preview, strict JSON boolean confirm=true + reason,
 * and automatic JSONL audit logging for ok / dry_run / error outcomes.
 */
export async function runGuardedWrite<
  TPreview extends Record<string, unknown>,
  TExec extends Record<string, unknown>,
>(args: {
  tool: string;
  method: string;
  path: string;
  resourceId?: string;
  dryRun?: boolean;
  confirm?: unknown;
  reason?: unknown;
  auditLogger: WriteAuditLogger;
  preview: () => TPreview;
  execute: (sanitizedReason: string) => Promise<TExec>;
}): Promise<{ dryRun: true; result: TPreview } | { dryRun: false; result: TExec }> {
  if (args.dryRun === true) {
    const reason =
      typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : "(dry-run)";
    const result = args.preview();
    args.auditLogger.log({
      tool: args.tool,
      method: args.method,
      path: args.path,
      resourceId: args.resourceId,
      dryRun: true,
      reason,
      outcome: "dry_run",
    });
    return { dryRun: true, result };
  }

  const sanitizedReason = requireWriteConfirm({ confirm: args.confirm, reason: args.reason });
  try {
    const result = await args.execute(sanitizedReason);
    args.auditLogger.log({
      tool: args.tool,
      method: args.method,
      path: args.path,
      resourceId: args.resourceId,
      dryRun: false,
      reason: sanitizedReason,
      outcome: "ok",
    });
    return { dryRun: false, result };
  } catch (err) {
    args.auditLogger.log({
      tool: args.tool,
      method: args.method,
      path: args.path,
      resourceId: args.resourceId,
      dryRun: false,
      reason: sanitizedReason,
      outcome: "error",
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
