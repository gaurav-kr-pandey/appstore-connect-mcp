// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { okResult, type RegisteredToolSpec, resolveAppId } from "../tools/types.js";

export function narrowPricePointsByAmount(
  points: Array<{ id: string; customerPrice: number; proceeds?: number; territory?: string }>,
  nearAmount?: number,
  nearCount = 10,
) {
  const sorted = [...points].sort((a, b) => a.customerPrice - b.customerPrice);
  if (nearAmount === undefined) {
    return sorted.slice(0, nearCount);
  }
  return [...sorted]
    .sort(
      (a, b) =>
        Math.abs(a.customerPrice - nearAmount) - Math.abs(b.customerPrice - nearAmount) ||
        a.customerPrice - b.customerPrice,
    )
    .slice(0, nearCount)
    .sort((a, b) => a.customerPrice - b.customerPrice);
}

export function createIapReadTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_list_iaps",
      toolset: "iap",
      isWrite: false,
      description:
        "List In-App Purchases (v2) for an app including state, productId, type, familySharable, reviewNote, localization count, review screenshot delivery state, and promotedPurchase status.",
      annotations: {
        title: "List In-App Purchases (v2)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        state: z
          .string()
          .optional()
          .describe(
            "Optional state filter (e.g. 'MISSING_METADATA', 'READY_TO_SUBMIT', 'APPROVED').",
          ),
        inAppPurchaseType: z
          .enum(["CONSUMABLE", "NON_CONSUMABLE", "NON_RENEWING_SUBSCRIPTION"])
          .optional()
          .describe("Optional IAP type filter."),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const client = ctx.getClient();
        const doc = await client.get<JsonApiDocument<JsonApiResource[]>>(
          `/v1/apps/${appId}/inAppPurchasesV2`,
          {
            "filter[state]": args.state as string | undefined,
            "filter[inAppPurchaseType]": args.inAppPurchaseType as string | undefined,
            include:
              "inAppPurchaseLocalizations,appStoreReviewScreenshot,iapPriceSchedule,inAppPurchaseAvailability,promotedPurchase,versions",
            "limit[inAppPurchaseLocalizations]": 50,
            "limit[versions]": 20,
            limit: 200,
          },
        );

        const included = doc.included ?? [];
        const byKey = new Map<string, JsonApiResource>();
        for (const inc of included) {
          byKey.set(`${inc.type}:${inc.id}`, inc);
        }

        const iaps = (Array.isArray(doc.data) ? doc.data : []).map((iap) => {
          const locRefs =
            (iap.relationships?.inAppPurchaseLocalizations?.data as
              | Array<{ id: string }>
              | undefined) ?? [];
          const ssRef = iap.relationships?.appStoreReviewScreenshot?.data as
            | { id?: string }
            | null
            | undefined;
          const ss = ssRef?.id
            ? byKey.get(`inAppPurchaseAppStoreReviewScreenshots:${ssRef.id}`)
            : undefined;
          const ssDelivery = (ss?.attributes?.assetDeliveryState ?? {}) as Record<string, unknown>;
          const promoRef = iap.relationships?.promotedPurchase?.data as
            | { id?: string }
            | null
            | undefined;
          const promo = promoRef?.id ? byKey.get(`promotedPurchases:${promoRef.id}`) : undefined;
          const versionRefs =
            (iap.relationships?.versions?.data as Array<{ id: string }> | undefined) ?? [];

          return {
            id: iap.id,
            name: iap.attributes?.name,
            productId: iap.attributes?.productId,
            inAppPurchaseType: iap.attributes?.inAppPurchaseType,
            state: iap.attributes?.state,
            familySharable: iap.attributes?.familySharable ?? false,
            reviewNote: iap.attributes?.reviewNote ?? null,
            localizationCount: locRefs.length,
            hasPriceSchedule: Boolean(iap.relationships?.iapPriceSchedule?.data),
            hasAvailability: Boolean(iap.relationships?.inAppPurchaseAvailability?.data),
            reviewScreenshotState: ss ? (ssDelivery.state ?? "UNKNOWN") : "MISSING",
            promotedPurchaseState: promo ? (promo.attributes?.state ?? "CONFIGURED") : null,
            inAppPurchaseVersionIds: versionRefs.map((v) => v.id),
          };
        });

        return okResult(`Found ${iaps.length} In-App Purchase(s) for app ${appId}.`, {
          appId,
          count: iaps.length,
          iaps,
        });
      },
    },
    {
      name: "asc_diagnose_iap_readiness",
      toolset: "iap",
      isWrite: false,
      description:
        "Deeply diagnose why an In-App Purchase is in MISSING_METADATA or blocked from review submission (checking localizations, availability, price schedule, review screenshot processing state, and draft promotedPurchase).",
      annotations: {
        title: "Diagnose IAP Readiness & MISSING_METADATA",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        iapId: z.string().min(1).describe("In-App Purchase v2 numeric ID."),
      },
      async handler(args, ctx) {
        const iapId = String(args.iapId);
        const client = ctx.getClient();
        const doc = await client.get<JsonApiDocument<JsonApiResource>>(
          `/v2/inAppPurchases/${iapId}`,
          {
            include:
              "inAppPurchaseLocalizations,appStoreReviewScreenshot,iapPriceSchedule,inAppPurchaseAvailability,promotedPurchase,images,versions",
            "limit[inAppPurchaseLocalizations]": 50,
            "limit[images]": 20,
            "limit[versions]": 20,
          },
        );
        const iap = doc.data;
        if (!iap) throw new Error(`IAP '${iapId}' not found.`);

        const included = doc.included ?? [];
        const iapVersions = included
          .filter((i) => i.type === "inAppPurchaseVersions")
          .map((v) => v.id);
        const locs = included.filter((i) => i.type === "inAppPurchaseLocalizations");
        const ss = included.find((i) => i.type === "inAppPurchaseAppStoreReviewScreenshots");
        const priceSched = included.find((i) => i.type === "inAppPurchasePriceSchedules");
        const avail = included.find((i) => i.type === "inAppPurchaseAvailabilities");
        const promo = included.find((i) => i.type === "promotedPurchases");
        const promoImgs = included.filter(
          (i) => i.type === "inAppPurchaseImages" || i.type === "promotedPurchaseImages",
        );

        const blockers: string[] = [];
        if (locs.length === 0) {
          blockers.push(
            "Missing at least one In-App Purchase localization (display name & description).",
          );
        } else {
          for (const l of locs) {
            if (!l.attributes?.name || !l.attributes?.description) {
              blockers.push(
                `Localization '${String(l.attributes?.locale)}' is missing display name or description.`,
              );
            }
          }
        }
        if (!avail) {
          blockers.push("Missing territory availability (configure availability before pricing).");
        }
        if (!priceSched) {
          blockers.push("Missing IAP price schedule.");
        }
        if (!ss) {
          blockers.push("Missing Review Information screenshot (required before submitting IAP).");
        } else {
          const delivery = (ss.attributes?.assetDeliveryState ?? {}) as {
            state?: string;
            errors?: unknown[];
          };
          if (delivery.state !== "COMPLETE") {
            blockers.push(
              `Review Information screenshot is in state '${String(delivery.state ?? "UNKNOWN")}' (must reach COMPLETE before clicking Add for Review).`,
            );
          }
        }
        if (promo && promo.attributes?.state === "MISSING_METADATA" && promoImgs.length === 0) {
          blockers.push(
            "Draft Promoted IAP exists without 1024x1024 promotional artwork (and requires StoreKit PurchaseIntent.intents / shouldAddStorePayment in binary). Either upload artwork or delete the draft promotedPurchase.",
          );
        }

        const state = String(iap.attributes?.state ?? "UNKNOWN");
        return okResult(
          `IAP '${String(iap.attributes?.name)}' (${String(iap.attributes?.productId)}) is ${state} — ${blockers.length} blocker(s) identified.`,
          {
            id: iap.id,
            name: iap.attributes?.name,
            productId: iap.attributes?.productId,
            state,
            familySharable: iap.attributes?.familySharable ?? false,
            inAppPurchaseVersionIds: iapVersions,
            readyToBundle: blockers.length === 0,
            blockers,
            localizations: locs.map((l) => ({
              id: l.id,
              locale: l.attributes?.locale,
              name: l.attributes?.name,
              description: l.attributes?.description,
            })),
          },
        );
      },
    },
    {
      name: "asc_list_iap_price_points",
      toolset: "iap",
      isWrite: false,
      description:
        "List valid Apple price points for an In-App Purchase in a territory, narrowed around a target nearAmount (avoiding dumping 600+ tiers into context).",
      annotations: {
        title: "List IAP Price Points (Near Amount)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        iapId: z.string().min(1).describe("In-App Purchase v2 numeric ID."),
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
          .describe(
            "Target customer price (e.g. 0 for Free tier, 14.99 for $14.99) to return closest tiers.",
          ),
        nearCount: z
          .number()
          .int()
          .min(1)
          .max(30)
          .optional()
          .describe("How many nearest tiers to return (default 10)."),
      },
      async handler(args, ctx) {
        const iapId = String(args.iapId);
        const requestedTerritories = Array.isArray(args.territories)
          ? Array.from(new Set((args.territories as string[]).map((t) => t.toUpperCase())))
          : [String(args.territory ?? "USA").toUpperCase()];
        const nearAmount = args.nearAmount as number | undefined;
        const nearCount = (args.nearCount as number | undefined) ?? 10;
        const client = ctx.getClient();

        const perTerritory = await Promise.all(
          requestedTerritories.map(async (terr) => {
            const page = await client.paginate({
              path: `/v2/inAppPurchases/${iapId}/pricePoints`,
              query: {
                "filter[territory]": terr,
                "fields[inAppPurchasePricePoints]": "customerPrice,proceeds",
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
            `Showing ${only.pricePoints.length} of ${only.totalAvailableTiers} valid IAP price points in ${only.territory}${nearAmount !== undefined ? ` nearest ${nearAmount}` : ""}${only.truncatedBy ? ` (truncated by ${only.truncatedBy})` : ""}.`,
            {
              iapId,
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
          `Loaded IAP price points across ${perTerritory.length} territories (${requestedTerritories.join(", ")}).`,
          {
            iapId,
            territories: requestedTerritories,
            byTerritory,
          },
        );
      },
    },
    {
      name: "asc_list_promoted_iaps",
      toolset: "iap",
      isWrite: false,
      description:
        "List Promoted In-App Purchases configured on an app along with visibility, enabled state, review/metadata state, and linked IAP or subscription ID.",
      annotations: {
        title: "List Promoted In-App Purchases",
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
        const doc = await client.get<JsonApiDocument<JsonApiResource[]>>(
          `/v1/apps/${appId}/promotedPurchases`,
          { include: "inAppPurchaseV2,subscription", limit: 50 },
        );
        const promos = (Array.isArray(doc.data) ? doc.data : []).map((p) => ({
          id: p.id,
          visibleForAllUsers: p.attributes?.visibleForAllUsers,
          enabled: p.attributes?.enabled,
          state: p.attributes?.state,
          inAppPurchaseId:
            (p.relationships?.inAppPurchaseV2?.data as { id?: string } | null | undefined)?.id ??
            null,
          subscriptionId:
            (p.relationships?.subscription?.data as { id?: string } | null | undefined)?.id ?? null,
        }));
        return okResult(`Found ${promos.length} Promoted IAP(s) for app ${appId}.`, {
          appId,
          count: promos.length,
          promotedPurchases: promos,
        });
      },
    },
    {
      name: "asc_list_subscriptions",
      toolset: "iap",
      isWrite: false,
      description:
        "List Auto-Renewable Subscription Groups and Subscriptions for an app including productId, state, subscriptionPeriod, groupLevel, Family Sharing, MISSING_METADATA count, and API 4.4.1 subscriptionVersionIds.",
      annotations: {
        title: "List Subscription Groups & Auto-Renewable Subscriptions",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        state: z
          .enum([
            "MISSING_METADATA",
            "READY_TO_SUBMIT",
            "WAITING_FOR_REVIEW",
            "IN_REVIEW",
            "DEVELOPER_ACTION_NEEDED",
            "PENDING_BINARY_APPROVAL",
            "APPROVED",
            "DEVELOPER_REMOVED_FROM_SALE",
            "REMOVED_FROM_SALE",
            "REJECTED",
          ])
          .optional()
          .describe("Optional subscription state filter."),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const client = ctx.getClient();
        const doc = await client.get<JsonApiDocument<JsonApiResource[]>>(
          `/v1/apps/${appId}/subscriptionGroups`,
          {
            "filter[subscriptions.state]": args.state as string | undefined,
            include: "subscriptions,subscriptionGroupLocalizations,versions",
            "limit[subscriptions]": 50,
            "limit[subscriptionGroupLocalizations]": 50,
            "limit[versions]": 20,
            limit: 100,
          },
        );

        const included = doc.included ?? [];
        const subMap = new Map<string, JsonApiResource>();
        const locMap = new Map<string, JsonApiResource>();
        for (const inc of included) {
          if (inc.type === "subscriptions") subMap.set(inc.id, inc);
          if (inc.type === "subscriptionGroupLocalizations") locMap.set(inc.id, inc);
        }

        let totalSubscriptions = 0;
        let missingMetadataCount = 0;
        const subscriptionGroups = (Array.isArray(doc.data) ? doc.data : []).map((grp) => {
          const subRefs =
            (grp.relationships?.subscriptions?.data as Array<{ id: string }> | undefined) ?? [];
          const locRefs =
            (grp.relationships?.subscriptionGroupLocalizations?.data as
              | Array<{ id: string }>
              | undefined) ?? [];
          const grpVerRefs =
            (grp.relationships?.versions?.data as Array<{ id: string }> | undefined) ?? [];

          const subscriptions = subRefs.map((ref) => {
            totalSubscriptions += 1;
            const s = subMap.get(ref.id);
            const st = String(s?.attributes?.state ?? "UNKNOWN");
            if (st === "MISSING_METADATA") missingMetadataCount += 1;
            const subVers =
              (s?.relationships?.versions?.data as Array<{ id: string }> | undefined) ?? [];
            return {
              id: ref.id,
              name: s?.attributes?.name ?? null,
              productId: s?.attributes?.productId ?? null,
              state: st,
              subscriptionPeriod: s?.attributes?.subscriptionPeriod ?? null,
              groupLevel: s?.attributes?.groupLevel ?? null,
              familySharable: s?.attributes?.familySharable ?? false,
              subscriptionVersionIds: subVers.map((v) => v.id),
            };
          });

          return {
            id: grp.id,
            referenceName: grp.attributes?.referenceName ?? null,
            localizationCount: locRefs.filter((r) => locMap.has(r.id)).length || locRefs.length,
            subscriptionGroupVersionIds: grpVerRefs.map((v) => v.id),
            subscriptions,
          };
        });

        return okResult(
          `Found ${subscriptionGroups.length} Subscription Group(s) and ${totalSubscriptions} Subscription(s) for app ${appId} (${missingMetadataCount} MISSING_METADATA).`,
          {
            appId,
            groupCount: subscriptionGroups.length,
            subscriptionCount: totalSubscriptions,
            missingMetadataCount,
            subscriptionGroups,
          },
        );
      },
    },
  ];
}
