// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { AscHttpClient, JsonApiDocument, JsonApiResource } from "../client/http.js";
import { defineTool, okResult, type RegisteredToolSpec, resolveAppId } from "../tools/types.js";
import { narrowPricePointsByAmount } from "./iap.js";

/**
 * Fetches AppAvailabilityV2 and counts all available territories accurately across all 175+ storefronts.
 * Apple caps `limit[territoryAvailabilities]` on `include=` at 50, so when 50 included records are returned
 * we query `/v2/appAvailabilities/{id}/territoryAvailabilities?limit=200` to get the full worldwide count.
 */
export async function fetchAppAvailabilitySummary(
  client: AscHttpClient,
  appId: string,
): Promise<{
  id: string;
  availableInNewTerritories: unknown;
  availableTerritoryCount: number;
} | null> {
  const availDoc = await client.get<JsonApiDocument<JsonApiResource>>(
    `/v1/apps/${appId}/appAvailabilityV2`,
    {
      include: "territoryAvailabilities",
      "limit[territoryAvailabilities]": 50,
    },
  );
  if (!availDoc.data) return null;

  const includedTerrs = (availDoc.included ?? []).filter(
    (t) => t.type === "territoryAvailabilities",
  );
  let availableTerritoryCount = includedTerrs.filter(
    (t) => t.attributes?.available === true,
  ).length;

  if (includedTerrs.length >= 50 && availDoc.data.id) {
    const fullTerrDoc = await client
      .get<JsonApiDocument<JsonApiResource[]>>(
        `/v2/appAvailabilities/${availDoc.data.id}/territoryAvailabilities`,
        {
          "fields[territoryAvailabilities]": "available",
          limit: 200,
        },
      )
      .catch(() => null);
    if (fullTerrDoc && Array.isArray(fullTerrDoc.data) && fullTerrDoc.data.length > 0) {
      availableTerritoryCount = fullTerrDoc.data.filter(
        (t) => t.attributes?.available === true,
      ).length;
    }
  }

  return {
    id: availDoc.data.id,
    availableInNewTerritories: availDoc.data.attributes?.availableInNewTerritories,
    availableTerritoryCount,
  };
}

export function createPricingReadTools(): RegisteredToolSpec[] {
  return [
    defineTool({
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
        const appId = await resolveAppId(args.appId, ctx);
        const client = ctx.getClient();

        const [schedRes, availRes] = await Promise.allSettled([
          client.get<JsonApiDocument<JsonApiResource>>(`/v1/apps/${appId}/appPriceSchedule`, {
            include: "baseTerritory",
          }),
          fetchAppAvailabilitySummary(client, appId),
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

        const availability = availRes.status === "fulfilled" ? availRes.value : null;

        return okResult(
          `App ${appId} pricing: baseTerritory=${String(baseTerritory ?? "unknown")}, ${manualPrices.length} manual price row(s), ${String(availability?.availableTerritoryCount ?? "unknown")} available territories.`,
          { appId, baseTerritory, manualPrices, availability },
        );
      },
    }),
    defineTool({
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
        territories: z
          .array(z.string().min(3).max(3))
          .min(1)
          .max(15)
          .optional()
          .describe(
            "Optional list of 3-letter Apple territory codes (up to 15, e.g. ['USA', 'IND', 'GBR']) for multi-territory PPP price-point lookup in one call.",
          ),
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
        const appId = await resolveAppId(args.appId, ctx);
        const requestedTerritories = Array.isArray(args.territories)
          ? Array.from(new Set(args.territories.map((t) => t.toUpperCase())))
          : [(args.territory ?? "USA").toUpperCase()];
        const nearAmount = args.nearAmount;
        const nearCount = args.nearCount ?? 10;
        const client = ctx.getClient();

        const perTerritory = await Promise.all(
          requestedTerritories.map(async (terr) => {
            const page = await client.paginate({
              path: `/v1/apps/${appId}/appPricePoints`,
              query: {
                "filter[territory]": terr,
                "fields[appPricePoints]": "customerPrice,proceeds",
                limit: 200,
              },
              maxItems: 1200,
              maxPages: 10,
              maxChars: 500_000,
            });
            const parsed = page.items.map((p) => ({
              id: p.id,
              territory: terr,
              customerPrice: Number.parseFloat(String(p.attributes?.customerPrice ?? "0")),
              proceeds: p.attributes?.proceeds
                ? Number.parseFloat(String(p.attributes.proceeds))
                : undefined,
            }));
            return {
              territory: terr,
              totalAvailableTiers: parsed.length,
              truncatedBy: page.truncatedBy ?? null,
              pricePoints: narrowPricePointsByAmount(parsed, nearAmount, nearCount),
            };
          }),
        );

        const only = perTerritory[0];
        if (perTerritory.length === 1 && only) {
          return okResult(
            `Showing ${only.pricePoints.length} of ${only.totalAvailableTiers} valid app price points in ${only.territory}${nearAmount !== undefined ? ` nearest ${nearAmount}` : ""}${only.truncatedBy ? ` (truncated by ${only.truncatedBy})` : ""}.`,
            {
              appId,
              territory: only.territory,
              totalAvailableTiers: only.totalAvailableTiers,
              truncatedBy: only.truncatedBy,
              pricePoints: only.pricePoints,
            },
          );
        }

        const byTerritory: Record<string, (typeof perTerritory)[number]> = {};
        for (const entry of perTerritory) byTerritory[entry.territory] = entry;
        return okResult(
          `Loaded app price points across ${perTerritory.length} territories (${requestedTerritories.join(", ")}).`,
          {
            appId,
            territories: requestedTerritories,
            byTerritory,
          },
        );
      },
    }),
  ];
}
