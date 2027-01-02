// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { requireExplicitAck, runGuardedWrite } from "../security/write-gate.js";
import { defineTool, okResult, type RegisteredToolSpec, resolveAppId } from "../tools/types.js";

const appManualPriceSchema = z.object({
  pricePointId: z
    .string()
    .min(1)
    .describe("Apple App Price Point ID (from asc_list_app_price_points)."),
  territory: z
    .string()
    .min(3)
    .max(3)
    .optional()
    .describe(
      "Optional 3-letter Apple territory code (e.g. 'IND', 'BRA') for multi-territory PPP manual price overrides.",
    ),
  startDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date.")
    .nullable()
    .optional()
    .describe(
      "Omit or null for opening baseline price; YYYY-MM-DD only for future scheduled changes.",
    ),
  endDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
});

export function createPricingWriteTools(): RegisteredToolSpec[] {
  return [
    defineTool({
      name: "asc_update_app_price_schedule",
      toolset: "pricing",
      isWrite: true,
      description:
        "Replace an app's App Price Schedule (baseTerritory + manualPrices via POST /v1/appPriceSchedules). Enforces undated opening baseline price, warns if an inflight version is pending review, and requires acknowledgeReplacesAll=true.",
      annotations: {
        title: "Update App Price Schedule (Whole Replace)",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        baseTerritory: z
          .string()
          .default("USA")
          .describe("3-letter Apple base territory (default 'USA')."),
        manualPrices: z
          .array(appManualPriceSchema)
          .min(1)
          .describe(
            "Manual price entries (at least one opening baseline entry must omit startDate).",
          ),
        acknowledgeReplacesAll: z
          .boolean()
          .optional()
          .describe(
            "Required true for live execution: confirms replacing the app's entire manual price schedule.",
          ),
        dryRun: z
          .boolean()
          .optional()
          .describe("Preview planned price schedule without mutating Apple."),
        confirm: z
          .boolean()
          .optional()
          .describe("Must be strict JSON boolean true to execute writes."),
        reason: z
          .string()
          .optional()
          .describe("Human-readable reason recorded in the JSONL audit log."),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId, ctx);
        const baseTerritory = (args.baseTerritory ?? "USA").toUpperCase();
        const manualPrices = args.manualPrices;

        const hasBaseBaseline = manualPrices.some(
          (p) => !p.startDate && (!p.territory || p.territory.toUpperCase() === baseTerritory),
        );
        if (!hasBaseBaseline) {
          throw new Error(
            `Invalid manualPrices: at least one opening baseline entry for baseTerritory '${baseTerritory}' must omit startDate (Apple rejects schedules without an undated base-territory baseline).`,
          );
        }
        const territoriesTargeted = Array.from(
          new Set([
            baseTerritory,
            ...manualPrices.map((p) => (p.territory ?? baseTerritory).toUpperCase()),
          ]),
        );

        const client = ctx.getClient();
        let inflightWarning: string | null = null;
        try {
          const versionsDoc = await client.get<JsonApiDocument<JsonApiResource[]>>(
            `/v1/apps/${appId}/appStoreVersions`,
            { limit: 5 },
          );
          const pending = (Array.isArray(versionsDoc.data) ? versionsDoc.data : []).find((v) => {
            const st = String(v.attributes?.appVersionState ?? v.attributes?.appStoreState ?? "");
            return st === "WAITING_FOR_REVIEW" || st === "IN_REVIEW";
          });
          if (pending) {
            inflightWarning = `Warning: version ${String(pending.attributes?.versionString)} is currently in '${String(pending.attributes?.appVersionState ?? pending.attributes?.appStoreState)}'. Changing app price now affects the live storefront immediately before approval.`;
          }
        } catch {
          // Best-effort inflight version advisory
        }

        const inlineIds = manualPrices.map((_, idx) => `\${app-price-${idx}}`);
        const body = {
          data: {
            type: "appPriceSchedules",
            relationships: {
              app: { data: { type: "apps", id: appId } },
              baseTerritory: { data: { type: "territories", id: baseTerritory } },
              manualPrices: {
                data: inlineIds.map((id) => ({ type: "appPrices", id })),
              },
            },
          },
          included: [
            { type: "territories", id: baseTerritory },
            ...manualPrices.map((p, idx) => ({
              type: "appPrices",
              id: inlineIds[idx],
              attributes: {
                ...(p.startDate ? { startDate: p.startDate } : {}),
                ...(p.endDate ? { endDate: p.endDate } : {}),
              },
              relationships: {
                appPricePoint: {
                  data: { type: "appPricePoints", id: p.pricePointId },
                },
              },
            })),
          ],
        };

        if (args.dryRun !== true) {
          requireExplicitAck(
            args.acknowledgeReplacesAll,
            "acknowledgeReplacesAll",
            "POST /v1/appPriceSchedules replaces the app's entire manual price schedule across territories.",
          );
        }

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_update_app_price_schedule",
          method: "POST",
          path: "/v1/appPriceSchedules",
          resourceId: appId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({
            appId,
            baseTerritory,
            territoriesTargeted,
            manualPrices,
            inflightWarning,
            body,
          }),
          execute: async () => {
            const doc = await client.post<JsonApiDocument<JsonApiResource>>(
              "/v1/appPriceSchedules",
              body,
            );
            return {
              id: doc.data?.id ?? appId,
              appId,
              baseTerritory,
              territoriesTargeted,
              priceCount: manualPrices.length,
              inflightWarning,
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would replace App Price Schedule for app '${appId}' (${manualPrices.length} price(s), base=${baseTerritory}).${inflightWarning ? ` ${inflightWarning}` : ""}`
            : `Updated App Price Schedule for app '${appId}' (${manualPrices.length} price(s), base=${baseTerritory}).${inflightWarning ? ` ${inflightWarning}` : ""}`,
          { dryRun, ...result },
        );
      },
    }),
  ];
}
