// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import type { z } from "zod";
import { AscApiError } from "../client/errors.js";
import type { AscHttpClient, JsonApiDocument, JsonApiResource } from "../client/http.js";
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
  resolvedDefaultAppId?: string;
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

export interface TypedToolSpec<TShape extends z.ZodRawShape> {
  name: string;
  toolset: ToolsetName;
  description: string;
  annotations: ToolAnnotationsSpec;
  isWrite: boolean;
  inputSchema: TShape;
  handler: (
    args: z.infer<z.ZodObject<TShape>>,
    ctx: ToolContext,
    progress: ProgressReporter,
  ) => Promise<ToolResponse>;
}

/**
 * Type-safe helper that infers handler `args` directly from the tool's Zod `inputSchema`
 * while returning a `RegisteredToolSpec` compatible with `ToolRegistry`.
 */
export function defineTool<TShape extends z.ZodRawShape>(
  spec: TypedToolSpec<TShape>,
): RegisteredToolSpec {
  return {
    ...spec,
    handler: (args, ctx, progress) =>
      spec.handler(args as z.infer<z.ZodObject<TShape>>, ctx, progress),
  };
}

const LIVE_APP_INFO_STATES = new Set([
  "READY_FOR_DISTRIBUTION",
  "READY_FOR_SALE",
  "REPLACED_WITH_NEW_INFO",
]);

const EDITABLE_DRAFT_APP_INFO_STATES = new Set([
  "PREPARE_FOR_SUBMISSION",
  "DEVELOPER_REJECTED",
  "REJECTED",
  "METADATA_REJECTED",
  "INVALID_BINARY",
  "READY_FOR_REVIEW",
]);

/**
 * Selects the appropriate `appInfos` record (preferring editable/inflight over locked live records)
 * and scopes `appInfoLocalizations` strictly to that `appInfo`'s relationship IDs so live and draft
 * localizations never collide when an app has multiple `appInfos`.
 */
export function resolveTargetAppInfo(
  infosDoc: JsonApiDocument<JsonApiResource[]> | null | undefined,
  options?: { preferEditable?: boolean; explicitAppInfoId?: string },
): {
  targetInfo: JsonApiResource | null;
  localizationsByLocale: Map<string, JsonApiResource>;
} {
  const infos = Array.isArray(infosDoc?.data) ? infosDoc.data : [];
  const included = infosDoc?.included ?? [];
  const getState = (info: JsonApiResource) =>
    String(info.attributes?.appStoreState ?? info.attributes?.state ?? "");

  let targetInfo: JsonApiResource | null = null;
  if (options?.explicitAppInfoId) {
    targetInfo = infos.find((i) => i.id === options.explicitAppInfoId) ?? null;
  } else if (options?.preferEditable !== false) {
    targetInfo =
      infos.find((i) => EDITABLE_DRAFT_APP_INFO_STATES.has(getState(i))) ??
      infos.find((i) => {
        const st = getState(i);
        return st !== "" && !LIVE_APP_INFO_STATES.has(st);
      }) ??
      infos[0] ??
      null;
  } else {
    targetInfo = infos[0] ?? null;
  }

  const localizationsByLocale = new Map<string, JsonApiResource>();
  if (!targetInfo) {
    return { targetInfo: null, localizationsByLocale };
  }

  const targetLocRefs = targetInfo.relationships?.appInfoLocalizations?.data;
  let allowedIds: Set<string> | null = null;
  let excludedIds: Set<string> | null = null;

  if (Array.isArray(targetLocRefs)) {
    allowedIds = new Set(
      (targetLocRefs as Array<{ id?: string }>).map((r) => r.id ?? "").filter(Boolean),
    );
  } else if (infos.length > 1) {
    excludedIds = new Set<string>();
    for (const other of infos) {
      if (other.id === targetInfo.id) continue;
      const otherRefs = other.relationships?.appInfoLocalizations?.data;
      if (Array.isArray(otherRefs)) {
        for (const r of otherRefs as Array<{ id?: string }>) {
          if (r.id) excludedIds.add(r.id);
        }
      }
    }
  }

  for (const inc of included) {
    if (inc.type !== "appInfoLocalizations" || typeof inc.attributes?.locale !== "string") {
      continue;
    }
    if (allowedIds && !allowedIds.has(inc.id)) continue;
    if (excludedIds?.has(inc.id)) continue;
    localizationsByLocale.set(inc.attributes.locale, inc);
  }

  return { targetInfo, localizationsByLocale };
}

export async function resolveAppId(
  provided: string | undefined,
  ctx: ToolContext,
): Promise<string> {
  const direct =
    provided?.trim() ||
    ctx.config.defaultAppId ||
    ctx.policy.defaultAppId ||
    ctx.resolvedDefaultAppId;
  if (direct) {
    return direct;
  }

  const bundleId = ctx.config.defaultBundleId?.trim();
  if (bundleId) {
    const client = ctx.getClient();
    const doc = await client.get<JsonApiDocument<JsonApiResource[]>>("/v1/apps", {
      "filter[bundleId]": bundleId,
      limit: 2,
    });
    const matches = Array.isArray(doc.data) ? doc.data : [];
    const exact =
      matches.find((a) => a.attributes?.bundleId === bundleId) ??
      (matches.length === 1 ? matches[0] : undefined);
    if (!exact?.id) {
      throw new AscApiError(
        404,
        "BUNDLE_ID_NOT_FOUND",
        `Could not resolve ASC_DEFAULT_BUNDLE_ID '${bundleId}' to an App Store Connect app.`,
        {
          remediation:
            "Verify ASC_DEFAULT_BUNDLE_ID matches an existing app in App Store Connect, or set numeric ASC_DEFAULT_APP_ID.",
        },
      );
    }
    ctx.resolvedDefaultAppId = exact.id;
    return exact.id;
  }

  throw new AscApiError(
    400,
    "MISSING_APP_ID",
    "Missing 'appId'. Pass appId explicitly, or set ASC_DEFAULT_APP_ID / ASC_DEFAULT_BUNDLE_ID / .asc-policy.json defaultAppId.",
    {
      remediation: "Call asc_list_apps to find your app's numeric App Store Connect ID.",
    },
  );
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
