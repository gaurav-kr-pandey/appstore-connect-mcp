import type { z } from "zod";
import { AscApiError } from "../client/errors.js";
import type { AscHttpClient } from "../client/http.js";
import type { ServerConfig, ToolsetName } from "../config.js";
import type { PolicyConfig } from "../policy/config.js";
import { redactSecrets, redactString } from "../security/redactor.js";
import type { WriteAuditLogger } from "../security/write-gate.js";

export interface ToolAnnotationsSpec {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ProgressReporter {
  report(progress: number, total?: number, message?: string): Promise<void>;
}

export interface ToolContext {
  config: ServerConfig;
  policy: PolicyConfig;
  policySourcePath?: string;
  policyWarning?: string;
  auditLogger: WriteAuditLogger;
  getClient: () => AscHttpClient;
}

export interface ToolResponse {
  [x: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface RegisteredToolSpec {
  name: string;
  toolset: ToolsetName;
  description: string;
  annotations: ToolAnnotationsSpec;
  isWrite: boolean;
  inputSchema: z.ZodRawShape;
  handler: (
    args: Record<string, unknown>,
    ctx: ToolContext,
    progress: ProgressReporter,
  ) => Promise<ToolResponse>;
}

export function resolveAppId(provided: string | undefined, ctx: ToolContext): string {
  const id = provided?.trim() || ctx.config.defaultAppId || ctx.policy.defaultAppId;
  if (!id) {
    throw new AscApiError(
      400,
      "MISSING_APP_ID",
      "Missing 'appId'. Pass appId explicitly, or set ASC_DEFAULT_APP_ID / .asc-policy.json defaultAppId.",
      {
        remediation: "Call asc_list_apps to find your app's numeric App Store Connect ID.",
      },
    );
  }
  return id;
}

export function okResult(summary: string, data: Record<string, unknown>): ToolResponse {
  const safeData = redactSecrets(data);
  const safeSummary = redactString(summary);
  return {
    content: [
      {
        type: "text",
        text: `${safeSummary}\n\n\`\`\`json\n${JSON.stringify(safeData, null, 2)}\n\`\`\``,
      },
    ],
    structuredContent: safeData,
  };
}

export function errorResult(err: unknown): ToolResponse {
  if (err instanceof AscApiError) {
    const payload = err.toStructuredError();
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `${err.message}${err.options.remediation ? `\n\nRemediation: ${err.options.remediation}` : ""}\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``,
        },
      ],
      structuredContent: payload,
    };
  }
  const msg = redactString(err instanceof Error ? err.message : String(err));
  const payload = { errorCode: "TOOL_ERROR", message: msg };
  return {
    isError: true,
    content: [{ type: "text", text: `Error: ${msg}` }],
    structuredContent: payload,
  };
}
