// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { okResult, type RegisteredToolSpec } from "../tools/types.js";

export function createMediaReadTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_list_media",
      toolset: "media",
      isWrite: false,
      description:
        "List App Store screenshots and App Preview videos for an App Store Version Localization in display order, surfacing assetDeliveryState, dimensions, errors, and previewFrameTimeCode.",
      annotations: {
        title: "List Version Localization Media (Screenshots & Previews)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        versionLocalizationId: z
          .string()
          .min(1)
          .describe("App Store Version Localization UUID (from asc_get_version_details)."),
      },
      async handler(args, ctx) {
        const locId = String(args.versionLocalizationId);
        const client = ctx.getClient();

        const [ssSetsDoc, prevSetsDoc] = await Promise.all([
          client.get<JsonApiDocument<JsonApiResource[]>>(
            `/v1/appStoreVersionLocalizations/${locId}/appScreenshotSets`,
            { include: "appScreenshots", "limit[appScreenshots]": 50, limit: 50 },
          ),
          client.get<JsonApiDocument<JsonApiResource[]>>(
            `/v1/appStoreVersionLocalizations/${locId}/appPreviewSets`,
            { include: "appPreviews", "limit[appPreviews]": 50, limit: 50 },
          ),
        ]);

        const ssById = new Map<string, JsonApiResource>();
        for (const inc of ssSetsDoc.included ?? []) {
          if (inc.type === "appScreenshots") ssById.set(inc.id, inc);
        }
        const prevById = new Map<string, JsonApiResource>();
        for (const inc of prevSetsDoc.included ?? []) {
          if (inc.type === "appPreviews") prevById.set(inc.id, inc);
        }

        const screenshotSets = (Array.isArray(ssSetsDoc.data) ? ssSetsDoc.data : []).map((set) => {
          const rels =
            (set.relationships?.appScreenshots?.data as Array<{ id: string }> | undefined) ?? [];
          const items = rels.map((ref, idx) => {
            const s = ssById.get(ref.id);
            const delivery = (s?.attributes?.assetDeliveryState ?? {}) as Record<string, unknown>;
            const img = (s?.attributes?.imageAsset ?? {}) as Record<string, unknown>;
            return {
              position: idx + 1,
              id: ref.id,
              fileName: s?.attributes?.fileName,
              fileSize: s?.attributes?.fileSize,
              width: img.width ?? null,
              height: img.height ?? null,
              deliveryState: delivery.state ?? null,
              errors: delivery.errors ?? [],
            };
          });
          return {
            id: set.id,
            screenshotDisplayType: set.attributes?.screenshotDisplayType,
            count: items.length,
            screenshots: items,
          };
        });

        const previewSets = (Array.isArray(prevSetsDoc.data) ? prevSetsDoc.data : []).map((set) => {
          const rels =
            (set.relationships?.appPreviews?.data as Array<{ id: string }> | undefined) ?? [];
          const items = rels.map((ref, idx) => {
            const p = prevById.get(ref.id);
            const delivery = (p?.attributes?.assetDeliveryState ?? {}) as Record<string, unknown>;
            return {
              position: idx + 1,
              id: ref.id,
              fileName: p?.attributes?.fileName,
              fileSize: p?.attributes?.fileSize,
              mimeType: p?.attributes?.mimeType,
              previewFrameTimeCode: p?.attributes?.previewFrameTimeCode ?? null,
              deliveryState: delivery.state ?? null,
              errors: delivery.errors ?? [],
            };
          });
          return {
            id: set.id,
            previewType: set.attributes?.previewType,
            count: items.length,
            previews: items,
          };
        });

        return okResult(
          `Media for localization ${locId}: ${screenshotSets.reduce((a, s) => a + s.count, 0)} screenshot(s), ${previewSets.reduce((a, p) => a + p.count, 0)} preview video(s).`,
          { versionLocalizationId: locId, screenshotSets, previewSets },
        );
      },
    },
    {
      name: "asc_get_asset_specs",
      toolset: "media",
      isWrite: false,
      description:
        "Retrieve official Apple App Asset Library reference specs (pixel resolutions, max counts, aspect ratios, video duration limits) filtered by placement type or device group.",
      annotations: {
        title: "Get Apple Media Asset Reference Specs",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        placementType: z
          .string()
          .optional()
          .describe(
            "Optional filter (e.g. 'APP_SCREENSHOT', 'APP_PREVIEW', 'PRODUCT_PAGE_HEADER_ASSET').",
          ),
      },
      async handler(args, ctx) {
        const client = ctx.getClient();
        const doc = await client.get<JsonApiDocument<JsonApiResource[] | JsonApiResource>>(
          "/v1/appAssetLibraryRefData",
        );
        const filter = (args.placementType as string | undefined)?.trim().toUpperCase();
        const rows = Array.isArray(doc.data) ? doc.data : doc.data ? [doc.data] : [];
        const referenceData = rows
          .map((item) => {
            const attrs = (item.attributes ?? {}) as Record<string, unknown>;
            const filteredAttrs: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(attrs)) {
              if (
                !filter ||
                k.toUpperCase().includes(filter) ||
                JSON.stringify(v).toUpperCase().includes(filter)
              ) {
                filteredAttrs[k] = v;
              }
            }
            return {
              id: item.id,
              attributes: filteredAttrs,
            };
          })
          .filter((entry) => !filter || Object.keys(entry.attributes).length > 0);

        return okResult(
          `Loaded Apple App Asset Library reference data (${referenceData.length} entry/entries)${filter ? ` filtered by '${filter}'` : ""}.`,
          { filter: filter ?? null, count: referenceData.length, referenceData },
        );
      },
    },
  ];
}
