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
        const appId = resolveAppId(args.appId as string | undefined, ctx);
        const client = ctx.getClient();
        const doc = await client.get<JsonApiDocument<JsonApiResource[]>>(
          `/v1/apps/${appId}/inAppPurchasesV2`,
          {
            "filter[state]": args.state as string | undefined,
            "filter[inAppPurchaseType]": args.inAppPurchaseType as string | undefined,
            include:
              "inAppPurchaseLocalizations,appStoreReviewScreenshot,iapPriceSchedule,inAppPurchaseAvailability,promotedPurchase",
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
              "inAppPurchaseLocalizations,appStoreReviewScreenshot,iapPriceSchedule,inAppPurchaseAvailability,promotedPurchase,images",
          },
        );
        const iap = doc.data;
        if (!iap) throw new Error(`IAP '${iapId}' not found.`);

        const included = doc.included ?? [];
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
        const territory = String(args.territory ?? "USA").toUpperCase();
        const nearAmount = args.nearAmount as number | undefined;
        const nearCount = (args.nearCount as number | undefined) ?? 10;
        const client = ctx.getClient();

        const page = await client.paginate({
          path: `/v2/inAppPurchases/${iapId}/pricePoints`,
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
          `Showing ${narrowed.length} of ${parsed.length} valid IAP price points in ${territory}${nearAmount !== undefined ? ` nearest ${nearAmount}` : ""}.`,
          { iapId, territory, totalAvailableTiers: parsed.length, pricePoints: narrowed },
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
        const appId = resolveAppId(args.appId as string | undefined, ctx);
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
  ];
}
