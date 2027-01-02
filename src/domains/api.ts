// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import {
  describeOperation,
  getSpecSummary,
  getTypedFileToolHint,
  matchOperation,
  nearestOperations,
  searchOperations,
  validateApiPath,
} from "../openapi/index.js";
import { requireWriteConfirm } from "../security/write-gate.js";
import { okResult, type RegisteredToolSpec } from "../tools/types.js";

const queryRecordSchema = z
  .record(
    z.string(),
    z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]),
  )
  .optional()
  .describe(
    "Optional query parameters as key-value pairs (e.g. { 'filter[platform]': 'MAC_OS', limit: 20 }).",
  );

export function createApiEscapeHatchTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_api_search",
      toolset: "api",
      isWrite: false,
      description:
        "Search all 1,300+ Apple App Store Connect OpenAPI operations by keyword or resource name to discover exact paths and HTTP methods.",
      annotations: {
        title: "Search Apple ASC OpenAPI Operations",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        query: z
          .string()
          .min(1)
          .describe(
            "Keyword or resource fragment (e.g. 'accessibilityDeclarations', 'inAppPurchaseVersions', 'nominations').",
          ),
        method: z
          .enum(["GET", "POST", "PATCH", "DELETE"])
          .optional()
          .describe("Optional HTTP method filter."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Max operations to return (default 20)."),
      },
      async handler(args) {
        const query = String(args.query);
        const method = args.method as "GET" | "POST" | "PATCH" | "DELETE" | undefined;
        const limit = (args.limit as number | undefined) ?? 20;
        const matches = searchOperations(query, method, limit);
        const spec = getSpecSummary();
        return okResult(
          `Found ${matches.length} matching operations in Apple ASC OpenAPI v${spec.specVersion} (${spec.operationCount} total).`,
          {
            specVersion: spec.specVersion,
            query,
            count: matches.length,
            operations: matches.map((m) => ({
              method: m.method,
              path: m.path,
              operationId: m.operationId,
              deprecated: m.deprecated ?? false,
              hasBody: m.hasBody ?? false,
            })),
          },
        );
      },
    },
    {
      name: "asc_api_describe",
      toolset: "api",
      isWrite: false,
      description:
        "Inspect the exact parameters, allowed enum values, and request-body metadata of a specific Apple App Store Connect OpenAPI operation.",
      annotations: {
        title: "Describe Apple ASC OpenAPI Operation",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        method: z.enum(["GET", "POST", "PATCH", "DELETE"]).describe("HTTP method."),
        path: z
          .string()
          .min(1)
          .describe(
            "Template or concrete path starting with /v1/-/v4/ (e.g. '/v1/apps/{id}/appStoreVersions').",
          ),
      },
      async handler(args) {
        const method = args.method as "GET" | "POST" | "PATCH" | "DELETE";
        const path = String(args.path);
        const op = describeOperation(method, path);
        if (!op) {
          const suggestions = nearestOperations(path, 5).map((s) => `${s.method} ${s.path}`);
          throw new Error(
            `Operation '${method} ${path}' not found in Apple OpenAPI index.${suggestions.length ? ` Nearest valid operations: ${suggestions.join(", ")}` : ""}`,
          );
        }
        return okResult(`Described ${op.method} ${op.path} (${op.operationId}).`, {
          operation: op,
          typedFileToolHint: getTypedFileToolHint(op.path),
        });
      },
    },
    {
      name: "asc_api_get",
      toolset: "api",
      isWrite: false,
      description:
        "Execute a read-only GET request against any Apple App Store Connect OpenAPI endpoint validated against the bundled spec, with automatic secret redaction and page-boundary cursor pagination.",
      annotations: {
        title: "Execute Validated Read-Only ASC API GET",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        path: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Relative API path starting with /v1/-/v4/ (e.g. '/v1/apps'). Omit if passing cursor.",
          ),
        query: queryRecordSchema,
        queryString: z
          .string()
          .optional()
          .describe(
            "Optional raw URL query string alternative (e.g. 'filter[locale]=en-US&limit=20') for MCP clients that quote bracketed JSON keys.",
          ),
        paginate: z
          .boolean()
          .optional()
          .describe("Set true to follow links.next up to maxItems/ASC_MAX_RESPONSE_CHARS."),
        maxItems: z
          .number()
          .int()
          .min(1)
          .max(2000)
          .optional()
          .describe("Max items when paginating (default 200)."),
        cursor: z
          .string()
          .min(1)
          .optional()
          .describe("Continuation cursor URL returned by a previous call."),
        allowUnknown: z
          .boolean()
          .optional()
          .describe(
            "Set true only to call a newly released Apple endpoint not yet in the bundled OpenAPI snapshot.",
          ),
      },
      async handler(args, ctx) {
        const path = args.path as string | undefined;
        const cursor = args.cursor as string | undefined;
        if (Boolean(path) === Boolean(cursor)) {
          throw new Error("Provide exactly one of 'path' or 'cursor'.");
        }

        const client = ctx.getClient();
        if (path) {
          validateApiPath(path);
          const matched = matchOperation("GET", path);
          if (!matched && args.allowUnknown !== true) {
            const suggestions = nearestOperations(path, 5).map((s) => `${s.method} ${s.path}`);
            throw new Error(
              `Unknown GET operation '${path}'. Use asc_api_search to find valid endpoints.${suggestions.length ? ` Nearest: ${suggestions.join(", ")}` : ""}`,
            );
          }
          if (matched) {
            const fileTool = getTypedFileToolHint(matched.path);
            if (fileTool) {
              throw new Error(
                `Endpoint '${matched.path}' returns gzipped binary TSV data. Use the dedicated '${fileTool}' tool instead.`,
              );
            }
          }
        }

        const mergedQuery: Record<
          string,
          string | number | boolean | readonly (string | number)[] | undefined
        > = {
          ...((args.query as Record<
            string,
            string | number | boolean | readonly (string | number)[] | undefined
          >) ?? {}),
        };
        if (typeof args.queryString === "string" && args.queryString.trim()) {
          const parsedParams = new URLSearchParams(args.queryString.trim().replace(/^\?/, ""));
          parsedParams.forEach((v, k) => {
            mergedQuery[k] = v;
          });
        }
        const effectiveQuery = Object.keys(mergedQuery).length > 0 ? mergedQuery : undefined;

        if (args.paginate || cursor) {
          const result = await client.paginate({
            path: path ?? "/v1/apps",
            query: effectiveQuery,
            maxItems: (args.maxItems as number | undefined) ?? 200,
            maxChars: ctx.config.maxResponseChars,
            cursorUrl: cursor,
          });
          return okResult(
            `Fetched ${result.items.length} item(s) across ${result.pagesFetched} page(s)${result.truncatedBy ? ` (stopped by ${result.truncatedBy}; pass nextCursor to continue)` : ""}.`,
            {
              count: result.items.length,
              pagesFetched: result.pagesFetched,
              truncatedBy: result.truncatedBy,
              nextCursor: result.nextCursor,
              data: result.items,
              included: result.included.length > 0 ? result.included : undefined,
            },
          );
        }

        const doc = await client.get(path as string, effectiveQuery);
        return okResult(`GET ${path} succeeded.`, { response: doc });
      },
    },
    {
      name: "asc_api_mutate",
      toolset: "api",
      isWrite: true,
      description:
        "Execute a validated write operation (POST, PATCH, or DELETE) against any Apple App Store Connect OpenAPI endpoint. Omitted in ASC_READ_ONLY=1 mode; requires strict JSON boolean confirm=true and a non-empty reason.",
      annotations: {
        title: "Execute Guarded ASC API Write (POST/PATCH/DELETE)",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        method: z.enum(["POST", "PATCH", "DELETE"]).describe("HTTP write method."),
        path: z.string().min(1).describe("Relative API path starting with /v1/-/v4/."),
        body: z.record(z.string(), z.unknown()).optional().describe("JSON:API request payload."),
        dryRun: z
          .boolean()
          .optional()
          .describe(
            "When true, validates path against Apple's OpenAPI spec and previews the request without sending it.",
          ),
        confirm: z
          .boolean()
          .optional()
          .describe("Must be JSON boolean true to execute a live write."),
        reason: z
          .string()
          .optional()
          .describe("Human-readable reason recorded in the JSONL write audit log."),
        allowUnknown: z
          .boolean()
          .optional()
          .describe("Set true only for brand-new Apple endpoints not yet indexed."),
      },
      async handler(args, ctx) {
        const method = args.method as "POST" | "PATCH" | "DELETE";
        const path = String(args.path);
        validateApiPath(path);

        const matched = matchOperation(method, path);
        if (!matched && args.allowUnknown !== true) {
          const suggestions = nearestOperations(path, 5).map((s) => `${s.method} ${s.path}`);
          throw new Error(
            `Unknown ${method} operation '${path}'. Use asc_api_search to find valid endpoints.${suggestions.length ? ` Nearest: ${suggestions.join(", ")}` : ""}`,
          );
        }

        if (args.dryRun === true) {
          const reason =
            typeof args.reason === "string" && args.reason.trim()
              ? args.reason.trim()
              : "(dry-run)";
          ctx.auditLogger.log({
            tool: "asc_api_mutate",
            method,
            path,
            dryRun: true,
            reason,
            outcome: "dry_run",
          });
          return okResult(`Dry-run validated ${method} ${path} (no changes sent to Apple).`, {
            dryRun: true,
            method,
            path,
            matchedOperationId: matched?.operationId ?? "(allowUnknown)",
            body: args.body,
          });
        }

        const reason = requireWriteConfirm({ confirm: args.confirm, reason: args.reason });
        const client = ctx.getClient();
        try {
          const res = await client.requestJson({
            method,
            path,
            body: args.body,
          });
          ctx.auditLogger.log({
            tool: "asc_api_mutate",
            method,
            path,
            dryRun: false,
            reason,
            outcome: "ok",
            httpStatus: res.status,
          });
          return okResult(`${method} ${path} succeeded (HTTP ${res.status}).`, {
            status: res.status,
            response: res.data,
          });
        } catch (err) {
          ctx.auditLogger.log({
            tool: "asc_api_mutate",
            method,
            path,
            dryRun: false,
            reason,
            outcome: "error",
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      },
    },
  ];
}
