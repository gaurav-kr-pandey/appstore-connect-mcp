import { appendFileSync, chmodSync, existsSync, mkdirSync } from "node:fs";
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
      const dir = dirname(this.filePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      const existed = existsSync(this.filePath);
      appendFileSync(this.filePath, line, { encoding: "utf8", mode: 0o600 });
      if (!existed && process.platform !== "win32") {
        try {
          chmodSync(this.filePath, 0o600);
        } catch {
          // Best-effort permission tightening
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[appstore-connect-mcp] Unable to write audit log (${this.filePath}): ${msg}`);
    }
  }
}
