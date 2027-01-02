// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { okResult, type RegisteredToolSpec, resolveAppId } from "../tools/types.js";

export function createAppsReadTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_list_apps",
      toolset: "apps",
      isWrite: false,
      description:
        "List apps in your App Store Connect account (paginated) with ID, name, bundleId, SKU, primaryLocale, and contentRightsDeclaration.",
      annotations: {
        title: "List App Store Connect Apps",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        bundleId: z
          .string()
          .optional()
          .describe("Optional exact bundle identifier filter (e.g. 'com.example.app')."),
        sku: z.string().optional().describe("Optional SKU filter."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Max apps to return (default 50)."),
        cursor: z.string().optional().describe("Optional pagination cursor from a previous call."),
      },
      async handler(args, ctx) {
        const client = ctx.getClient();
        const limit = (args.limit as number | undefined) ?? 50;
        const page = await client.paginate({
          path: "/v1/apps",
          query: {
            "filter[bundleId]": args.bundleId as string | undefined,
            "filter[sku]": args.sku as string | undefined,
            limit: Math.min(limit, 200),
          },
          maxItems: limit,
          maxChars: ctx.config.maxResponseChars,
          cursorUrl: args.cursor as string | undefined,
        });

        const apps = page.items.map((a) => ({
          id: a.id,
          name: a.attributes?.name,
          bundleId: a.attributes?.bundleId,
          sku: a.attributes?.sku,
          primaryLocale: a.attributes?.primaryLocale,
          contentRightsDeclaration: a.attributes?.contentRightsDeclaration,
          isOrEverWasMadeForKids: a.attributes?.isOrEverWasMadeForKids,
        }));

        return okResult(`Found ${apps.length} app(s) in App Store Connect.`, {
          count: apps.length,
          nextCursor: page.nextCursor,
          apps,
        });
      },
    },
    {
      name: "asc_get_aso_catalog",
      toolset: "apps",
      isWrite: false,
      description:
        "Inspect Apple's structured ASO surfaces: platform App Categories catalog, an app's AppTags (with visibleInAppStore status), and aggregated SearchKeywords.",
      annotations: {
        title: "Get Structured ASO Catalog (Categories, Tags, Keywords)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z
          .string()
          .optional()
          .describe("App Store Connect app ID (optional if ASC_DEFAULT_APP_ID is set)."),
        platform: z
          .enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"])
          .optional()
          .describe("Platform filter for App Categories catalog (default from policy or MAC_OS)."),
        locale: z
          .string()
          .min(2)
          .optional()
          .describe(
            "Locale for /searchKeywords (defaults to app's primaryLocale or 'en-US'; Apple requires filter[locale]).",
          ),
        includeCategories: z
          .boolean()
          .optional()
          .describe(
            "Set true to include Apple's full category catalog for the platform (default true).",
          ),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const platform =
          (args.platform as string | undefined) ?? ctx.policy.defaultPlatform ?? "MAC_OS";
        const includeCategories = (args.includeCategories as boolean | undefined) ?? true;
        const client = ctx.getClient();

        let locale = (args.locale as string | undefined)?.trim();
        if (!locale) {
          const appMeta = await client
            .get<JsonApiDocument<JsonApiResource>>(`/v1/apps/${appId}`, {
              "fields[apps]": "primaryLocale",
            })
            .catch(() => null);
          locale = (appMeta?.data?.attributes?.primaryLocale as string | undefined) || "en-US";
        }

        const [categoriesRes, tagsRes, keywordsRes] = await Promise.allSettled([
          includeCategories
            ? client.get<JsonApiDocument<JsonApiResource[]>>("/v1/appCategories", {
                "filter[platforms]": platform,
                limit: 200,
              })
            : Promise.resolve(null),
          client.get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/appTags`, {
            limit: 100,
          }),
          // Note: Apple's appKeywords resource has no attributes (the ID itself is the keyword).
          // Apple requires filter[locale] on /v1/apps/{id}/searchKeywords.
          client.get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/searchKeywords`, {
            "filter[locale]": locale,
            "filter[platform]": platform,
            limit: 100,
          }),
        ]);

        const categories =
          categoriesRes.status === "fulfilled" && categoriesRes.value?.data
            ? (categoriesRes.value.data as JsonApiResource[]).map((c) => ({
                id: c.id,
                platforms: c.attributes?.platforms,
              }))
            : [];

        const appTags =
          tagsRes.status === "fulfilled" && tagsRes.value?.data
            ? (tagsRes.value.data as JsonApiResource[]).map((t) => ({
                id: t.id,
                name: t.attributes?.name,
                visibleInAppStore: t.attributes?.visibleInAppStore,
              }))
            : [];

        const searchKeywords =
          keywordsRes.status === "fulfilled" && keywordsRes.value?.data
            ? (keywordsRes.value.data as JsonApiResource[]).map((k) => k.id)
            : [];

        return okResult(
          `ASO catalog for app ${appId} (${platform}, ${locale}): ${categories.length} categories, ${appTags.length} appTags, ${searchKeywords.length} searchKeywords.`,
          {
            appId,
            platform,
            locale,
            categories,
            appTags,
            searchKeywords,
            notes: {
              appTagsStatus: tagsRes.status === "rejected" ? String(tagsRes.reason) : "ok",
              searchKeywordsStatus:
                keywordsRes.status === "rejected" ? String(keywordsRes.reason) : "ok",
            },
          },
        );
      },
    },
    {
      name: "asc_get_signing_inventory",
      toolset: "apps",
      isWrite: false,
      description:
        "Inspect code-signing and provisioning health across your team: Bundle IDs, enabled capabilities, Provisioning Profiles (flagging INVALID/expired profiles causing ITMS-90889), and Signing Certificates (flagging expired or expiring-within-30-days certs; raw certificate/profile payloads are never echoed).",
      annotations: {
        title: "Get Bundle IDs, Capabilities, Profiles & Signing Certificates",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        bundleIdFilter: z
          .string()
          .optional()
          .describe("Optional bundle identifier filter (e.g. 'com.example.app')."),
        platform: z
          .enum(["IOS", "MAC_OS", "UNIVERSAL"])
          .optional()
          .describe("Optional Bundle ID platform filter."),
      },
      async handler(args, ctx) {
        const client = ctx.getClient();
        const identifier =
          (args.bundleIdFilter as string | undefined)?.trim() ||
          ctx.config.defaultBundleId ||
          undefined;

        const [bundlesPage, certsPage] = await Promise.all([
          client.paginate({
            path: "/v1/bundleIds",
            query: {
              "filter[identifier]": identifier,
              "filter[platform]": args.platform as string | undefined,
              include: "profiles,bundleIdCapabilities",
              "limit[profiles]": 50,
              "limit[bundleIdCapabilities]": 50,
              limit: 200,
            },
            maxItems: 200,
            maxChars: ctx.config.maxResponseChars,
          }),
          client.paginate({
            path: "/v1/certificates",
            query: { limit: 200 },
            maxItems: 200,
            maxChars: ctx.config.maxResponseChars,
          }),
        ]);

        const nowMs = Date.now();
        const soonMs = 30 * 24 * 60 * 60 * 1000;
        const warnings: string[] = [];

        const capMap = new Map<string, JsonApiResource>();
        const profMap = new Map<string, JsonApiResource>();
        for (const inc of bundlesPage.included) {
          if (inc.type === "bundleIdCapabilities") capMap.set(inc.id, inc);
          if (inc.type === "profiles") profMap.set(inc.id, inc);
        }

        const bundleIds = bundlesPage.items.map((b) => {
          const capRefs =
            (b.relationships?.bundleIdCapabilities?.data as Array<{ id: string }> | undefined) ??
            [];
          const profRefs =
            (b.relationships?.profiles?.data as Array<{ id: string }> | undefined) ?? [];

          const capabilities = capRefs
            .map((r) => capMap.get(r.id)?.attributes?.capabilityType)
            .filter(Boolean);

          const profiles = profRefs.map((r) => {
            const p = profMap.get(r.id);
            const state = String(p?.attributes?.profileState ?? "UNKNOWN");
            const expStr = (p?.attributes?.expirationDate as string | undefined) ?? null;
            const expMs = expStr ? Date.parse(expStr) : Number.NaN;
            const isExpired = Number.isFinite(expMs) && expMs < nowMs;
            if (state !== "ACTIVE" || isExpired) {
              warnings.push(
                `Provisioning profile '${String(p?.attributes?.name ?? r.id)}' (${String(b.attributes?.identifier)}) is ${state}${isExpired ? " (expired)" : ""} — regenerate before archiving to avoid ITMS-90889.`,
              );
            }
            return {
              id: r.id,
              name: p?.attributes?.name ?? null,
              profileType: p?.attributes?.profileType ?? null,
              profileState: state,
              expirationDate: expStr,
              isExpired,
            };
          });

          return {
            id: b.id,
            identifier: b.attributes?.identifier,
            name: b.attributes?.name,
            platform: b.attributes?.platform,
            seedId: b.attributes?.seedId,
            capabilities,
            profiles,
          };
        });

        const certificates = certsPage.items.map((c) => {
          const expStr = (c.attributes?.expirationDate as string | undefined) ?? null;
          const expMs = expStr ? Date.parse(expStr) : Number.NaN;
          const isExpired = Number.isFinite(expMs) && expMs < nowMs;
          const expiringWithin30Days =
            Number.isFinite(expMs) && !isExpired && expMs - nowMs <= soonMs;
          if (isExpired || expiringWithin30Days) {
            warnings.push(
              `Certificate '${String(c.attributes?.displayName ?? c.attributes?.name ?? c.id)}' (${String(c.attributes?.certificateType)}) ${isExpired ? "has EXPIRED" : "expires within 30 days"} (${expStr}).`,
            );
          }
          return {
            id: c.id,
            displayName: c.attributes?.displayName ?? c.attributes?.name ?? null,
            certificateType: c.attributes?.certificateType ?? null,
            platform: c.attributes?.platform ?? null,
            serialNumber: c.attributes?.serialNumber ?? null,
            expirationDate: expStr,
            isExpired,
            expiringWithin30Days,
          };
        });

        return okResult(
          `Signing inventory: ${bundleIds.length} Bundle ID(s), ${certificates.length} Certificate(s), ${warnings.length} warning(s).`,
          {
            bundleIdCount: bundleIds.length,
            certificateCount: certificates.length,
            warnings,
            bundleIds,
            certificates,
          },
        );
      },
    },
  ];
}
