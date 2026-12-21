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
        includeCategories: z
          .boolean()
          .optional()
          .describe(
            "Set true to include Apple's full category catalog for the platform (default true).",
          ),
      },
      async handler(args, ctx) {
        const appId = resolveAppId(args.appId as string | undefined, ctx);
        const platform =
          (args.platform as string | undefined) ?? ctx.policy.defaultPlatform ?? "MAC_OS";
        const includeCategories = (args.includeCategories as boolean | undefined) ?? true;
        const client = ctx.getClient();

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
          // Do not pass sparse fieldsets on appKeywords.
          client.get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/searchKeywords`, {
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
          `ASO catalog for app ${appId} (${platform}): ${categories.length} categories, ${appTags.length} appTags, ${searchKeywords.length} searchKeywords.`,
          {
            appId,
            platform,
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
  ];
}
