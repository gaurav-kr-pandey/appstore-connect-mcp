// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { okResult, type RegisteredToolSpec, resolveAppId } from "../tools/types.js";
import { narrowPricePointsByAmount } from "./iap.js";

export function createPricingReadTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_get_pricing_and_availability",
      toolset: "pricing",
      isWrite: false,
      description:
        "Inspect an app's current App Price Schedule (base territory, manual prices, automatic prices) and territory availability (v2).",
      annotations: {
        title: "Get App Pricing Schedule & Territory Availability",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const client = ctx.getClient();

        const [schedRes, availRes] = await Promise.allSettled([
          client.get<JsonApiDocument<JsonApiResource>>(`/v1/apps/${appId}/appPriceSchedule`, {
            include: "baseTerritory",
          }),
          client.get<JsonApiDocument<JsonApiResource>>(`/v1/apps/${appId}/appAvailabilityV2`, {
            include: "territoryAvailabilities",
          }),
        ]);

        const scheduleId =
          schedRes.status === "fulfilled" && schedRes.value.data?.id
            ? schedRes.value.data.id
            : appId;
        const [manualRes] = await Promise.allSettled([
          client.get<JsonApiDocument<JsonApiResource[]>>(
            `/v1/appPriceSchedules/${scheduleId}/manualPrices`,
            { include: "appPricePoint,territory", limit: 50 },
          ),
        ]);

        const baseTerritory =
          schedRes.status === "fulfilled"
            ? ((schedRes.value.data?.relationships?.baseTerritory?.data as { id?: string } | null)
                ?.id ?? null)
            : null;

        const manualPrices: Array<Record<string, unknown>> = [];
        if (manualRes.status === "fulfilled") {
          const ppMap = new Map<string, JsonApiResource>();
          for (const inc of manualRes.value.included ?? []) {
            if (inc.type === "appPricePoints") ppMap.set(inc.id, inc);
          }
          for (const row of Array.isArray(manualRes.value.data) ? manualRes.value.data : []) {
            const ppRef = row.relationships?.appPricePoint?.data as
              | { id?: string }
              | null
              | undefined;
            const pp = ppRef?.id ? ppMap.get(ppRef.id) : undefined;
            const terrRef = row.relationships?.territory?.data as
              | { id?: string }
              | null
              | undefined;
            manualPrices.push({
              id: row.id,
              territory: terrRef?.id ?? baseTerritory,
              startDate: row.attributes?.startDate ?? null,
              endDate: row.attributes?.endDate ?? null,
              customerPrice: pp?.attributes?.customerPrice ?? null,
              proceeds: pp?.attributes?.proceeds ?? null,
            });
          }
        }

        const availability =
          availRes.status === "fulfilled" && availRes.value.data
            ? {
                id: availRes.value.data.id,
                availableInNewTerritories:
                  availRes.value.data.attributes?.availableInNewTerritories,
                availableTerritoryCount: (availRes.value.included ?? []).filter(
                  (t) => t.type === "territoryAvailabilities" && t.attributes?.available === true,
                ).length,
              }
            : null;

        return okResult(
          `App ${appId} pricing: baseTerritory=${String(baseTerritory ?? "unknown")}, ${manualPrices.length} manual price row(s), ${String(availability?.availableTerritoryCount ?? "unknown")} available territories.`,
          { appId, baseTerritory, manualPrices, availability },
        );
      },
    },
    {
      name: "asc_list_app_price_points",
      toolset: "pricing",
      isWrite: false,
      description:
        "List valid Apple price points for an app in a territory (including $0.00 Free tier), narrowed around a target nearAmount.",
      annotations: {
        title: "List App Price Points (Near Amount)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        territory: z
          .string()
          .default("USA")
          .describe("3-letter Apple territory code (default 'USA')."),
        nearAmount: z
          .number()
          .min(0)
          .optional()
          .describe("Target price (e.g. 0 for Free, 14.99 for $14.99) to return closest tiers."),
        nearCount: z
          .number()
          .int()
          .min(1)
          .max(30)
          .optional()
          .describe("How many nearest tiers to return (default 10)."),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const territory = String(args.territory ?? "USA").toUpperCase();
        const nearAmount = args.nearAmount as number | undefined;
        const nearCount = (args.nearCount as number | undefined) ?? 10;
        const client = ctx.getClient();

        const page = await client.paginate({
          path: `/v1/apps/${appId}/appPricePoints`,
          query: { "filter[territory]": territory, limit: 200 },
          maxItems: 1000,
          maxPages: 10,
          maxChars: 250_000,
        });

        const parsed = page.items.map((p) => ({
          id: p.id,
          territory,
          customerPrice: Number.parseFloat(String(p.attributes?.customerPrice ?? "0")),
          proceeds: p.attributes?.proceeds
            ? Number.parseFloat(String(p.attributes.proceeds))
            : undefined,
        }));

        const narrowed = narrowPricePointsByAmount(parsed, nearAmount, nearCount);
        return okResult(
          `Showing ${narrowed.length} of ${parsed.length} valid app price points in ${territory}${nearAmount !== undefined ? ` nearest ${nearAmount}` : ""}.`,
          { appId, territory, totalAvailableTiers: parsed.length, pricePoints: narrowed },
        );
      },
    },
  ];
}
