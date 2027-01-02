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
            "Optional placement filter (e.g. 'APP_SCREENSHOT', 'APP_PREVIEW', 'PRODUCT_PAGE_HEADER_ASSET') or platform alias ('MAC', 'DESKTOP', 'IPHONE', 'IPAD', 'VISION', 'TV', 'WATCH').",
          ),
        deviceGroup: z
          .string()
          .optional()
          .describe(
            "Optional device group / platform filter (e.g. 'MAC', 'DESKTOP', 'IPHONE', 'IPAD', 'VISION_PRO', 'TV', 'WATCH').",
          ),
      },
      async handler(args, ctx) {
        const client = ctx.getClient();
        const doc = await client.get<JsonApiDocument<JsonApiResource[] | JsonApiResource>>(
          "/v1/appAssetLibraryRefData",
        );
        const normalizeGroupAlias = (raw?: string): string | undefined => {
          const t = raw?.trim().toUpperCase();
          if (!t) return undefined;
          if (t === "DESKTOP" || t === "MACOS" || t === "MAC_OS" || t === "MAC")
            return "MAC_PROFILE";
          if (t === "VISION" || t === "VISIONOS" || t === "VISION_OS") return "VISION_PRO_PROFILE";
          if (t === "TVOS" || t === "TV_OS" || t === "TV") return "TV_PROFILE";
          return t;
        };
        const groupMatchTokens = (groupNorm?: string): string[] => {
          if (!groupNorm) return [];
          if (groupNorm === "MAC_PROFILE") return ["MAC_PROFILE", "MAC", "DESKTOP"];
          if (groupNorm === "VISION_PRO_PROFILE") return ["VISION_PRO_PROFILE", "VISION"];
          if (groupNorm === "TV_PROFILE") return ["TV_PROFILE", "TV", "APPLE_TV"];
          return [groupNorm];
        };
        const matchesAnyToken = (value: string, tokens: string[]): boolean => {
          if (tokens.length === 0) return true;
          const upper = value.toUpperCase();
          return tokens.some((tok) => upper.includes(tok));
        };
        const rawFilter = (args.placementType as string | undefined)?.trim().toUpperCase();
        const rawDevice = normalizeGroupAlias(args.deviceGroup as string | undefined);
        const aliasFromPlacement =
          rawFilter &&
          [
            "DESKTOP",
            "MAC",
            "MACOS",
            "MAC_OS",
            "IPHONE",
            "IPAD",
            "VISION",
            "VISIONOS",
            "VISION_OS",
            "TV",
            "TVOS",
            "TV_OS",
            "WATCH",
          ].includes(rawFilter)
            ? normalizeGroupAlias(rawFilter)
            : undefined;
        const placementFilter = aliasFromPlacement ? undefined : rawFilter;
        const groupFilter = rawDevice ?? aliasFromPlacement;
        const groupTokens = groupMatchTokens(groupFilter);

        const rows = Array.isArray(doc.data) ? doc.data : doc.data ? [doc.data] : [];
        const referenceData = rows
          .map((item) => {
            const attrs = (item.attributes ?? {}) as Record<string, unknown>;
            const hasStructuredSchema =
              Array.isArray(attrs.features) ||
              Array.isArray(attrs.groups) ||
              Array.isArray(attrs.placementProfileGroups) ||
              Array.isArray(attrs.placementTypes) ||
              Array.isArray(attrs.imageSpecs) ||
              Array.isArray(attrs.videoSpecs);
            if (hasStructuredSchema && (placementFilter || groupFilter)) {
              const matchedGroupIds = new Set<string>();
              const matchedPlacementTypeIds = new Set<string>();
              const matchedSpecIds = new Set<string>();
              const matchedDisplayClassIds = new Set<string>();

              const filteredFeatures: Array<Record<string, unknown>> = [];
              if (Array.isArray(attrs.features)) {
                for (const feat of attrs.features as Array<Record<string, unknown>>) {
                  const policies = Array.isArray(feat.placementPolicies)
                    ? (feat.placementPolicies as Array<Record<string, unknown>>)
                    : [];
                  const matchedPolicies = policies
                    .filter((pol) => {
                      const pt = String(pol.placementType ?? "").toUpperCase();
                      return !placementFilter || pt.includes(placementFilter);
                    })
                    .map((pol) => {
                      const pt = String(pol.placementType ?? "");
                      const limits = Array.isArray(pol.groupLimits)
                        ? (pol.groupLimits as Array<Record<string, unknown>>)
                        : [];
                      const filteredLimits = limits
                        .map((gl) => {
                          const gids = Array.isArray(gl.groupIds)
                            ? (gl.groupIds as string[]).filter((g) =>
                                matchesAnyToken(g, groupTokens),
                              )
                            : [];
                          for (const g of gids) matchedGroupIds.add(g);
                          return { ...gl, groupIds: gids };
                        })
                        .filter((gl) => gl.groupIds.length > 0);
                      if (filteredLimits.length > 0 && pt) matchedPlacementTypeIds.add(pt);
                      return { ...pol, groupLimits: filteredLimits };
                    })
                    .filter((pol) => pol.groupLimits.length > 0);
                  if (matchedPolicies.length > 0) {
                    filteredFeatures.push({
                      featureId: feat.featureId,
                      placementPolicies: matchedPolicies,
                    });
                  }
                }
              }

              // OpenAPI v4.6.1 placementProfileGroups: { placementProfileGroupId, platform, displayClassId }
              const filteredProfileGroups = Array.isArray(attrs.placementProfileGroups)
                ? (attrs.placementProfileGroups as Array<Record<string, unknown>>).filter((g) => {
                    const gid = String(g.placementProfileGroupId ?? "");
                    const plat = String(g.platform ?? "");
                    const dc = String(g.displayClassId ?? "");
                    const matchesGroup =
                      groupTokens.length === 0 ||
                      matchesAnyToken(gid, groupTokens) ||
                      matchesAnyToken(plat, groupTokens) ||
                      matchesAnyToken(dc, groupTokens);
                    if (!matchesGroup) return false;
                    if (matchedGroupIds.size > 0 && gid && !matchedGroupIds.has(gid)) {
                      return false;
                    }
                    if (gid) matchedGroupIds.add(gid);
                    if (dc) matchedDisplayClassIds.add(dc);
                    return true;
                  })
                : undefined;

              // OpenAPI v4.6.1 placementTypes: { placementTypeId, acceptsAssetCategories, specMappings: [{ placementGroupId, specs }] }
              const filteredPlacementTypes = Array.isArray(attrs.placementTypes)
                ? (attrs.placementTypes as Array<Record<string, unknown>>)
                    .filter((pt) => {
                      const ptId = String(pt.placementTypeId ?? "").toUpperCase();
                      if (placementFilter && !ptId.includes(placementFilter)) return false;
                      if (
                        matchedPlacementTypeIds.size > 0 &&
                        !matchedPlacementTypeIds.has(String(pt.placementTypeId ?? ""))
                      ) {
                        return false;
                      }
                      return true;
                    })
                    .map((pt) => {
                      const mappings = Array.isArray(pt.specMappings)
                        ? (pt.specMappings as Array<Record<string, unknown>>).filter((m) => {
                            const pgId = String(m.placementGroupId ?? "");
                            if (matchedGroupIds.size > 0) return matchedGroupIds.has(pgId);
                            return matchesAnyToken(pgId, groupTokens);
                          })
                        : [];
                      for (const m of mappings) {
                        if (Array.isArray(m.specs)) {
                          for (const sid of m.specs as string[]) matchedSpecIds.add(sid);
                        }
                      }
                      return { ...pt, specMappings: mappings };
                    })
                    .filter(
                      (pt) =>
                        !Array.isArray(pt.specMappings) ||
                        pt.specMappings.length > 0 ||
                        groupTokens.length === 0,
                    )
                : undefined;

              const filterSpecs = (
                rawSpecs: unknown,
              ): Array<Record<string, unknown>> | undefined =>
                Array.isArray(rawSpecs)
                  ? (rawSpecs as Array<Record<string, unknown>>).filter((sp) => {
                      const sid = String(sp.specId ?? "");
                      if (matchedSpecIds.size > 0) return matchedSpecIds.has(sid);
                      const compat = Array.isArray(sp.compatiblePlacementTypes)
                        ? (sp.compatiblePlacementTypes as string[])
                        : [];
                      if (
                        placementFilter &&
                        compat.length > 0 &&
                        !compat.some((c) => c.toUpperCase().includes(placementFilter))
                      ) {
                        return false;
                      }
                      if (
                        groupTokens.length > 0 &&
                        !matchesAnyToken(`${sid} ${String(sp.shortName ?? "")}`, groupTokens)
                      ) {
                        return false;
                      }
                      return true;
                    })
                  : undefined;

              const filteredImageSpecs = filterSpecs(attrs.imageSpecs);
              const filteredVideoSpecs = filterSpecs(attrs.videoSpecs);

              const filteredDisplayClasses = Array.isArray(attrs.displayClasses)
                ? (attrs.displayClasses as Array<Record<string, unknown>>).filter((dc) => {
                    const dcId = String(dc.displayClassId ?? "");
                    const fam = String(dc.deviceFamily ?? "");
                    if (matchedDisplayClassIds.size > 0) return matchedDisplayClassIds.has(dcId);
                    return matchesAnyToken(`${dcId} ${fam}`, groupTokens);
                  })
                : undefined;

              // Legacy `groups` shape support
              const filteredGroups = Array.isArray(attrs.groups)
                ? (attrs.groups as Array<Record<string, unknown>>).filter((g) => {
                    const gid = String(g.groupId ?? g.id ?? "");
                    if (groupTokens.length > 0 && !matchesAnyToken(gid, groupTokens)) return false;
                    if (matchedGroupIds.size > 0 && !matchedGroupIds.has(gid)) return false;
                    return true;
                  })
                : undefined;

              const outAttrs: Record<string, unknown> = {};
              if (filteredFeatures.length > 0) outAttrs.features = filteredFeatures;
              if (filteredProfileGroups && filteredProfileGroups.length > 0) {
                outAttrs.placementProfileGroups = filteredProfileGroups;
              }
              if (filteredPlacementTypes && filteredPlacementTypes.length > 0) {
                outAttrs.placementTypes = filteredPlacementTypes;
              }
              if (filteredImageSpecs && filteredImageSpecs.length > 0) {
                outAttrs.imageSpecs = filteredImageSpecs;
              }
              if (filteredVideoSpecs && filteredVideoSpecs.length > 0) {
                outAttrs.videoSpecs = filteredVideoSpecs;
              }
              if (filteredDisplayClasses && filteredDisplayClasses.length > 0) {
                outAttrs.displayClasses = filteredDisplayClasses;
              }
              if (filteredGroups && filteredGroups.length > 0) outAttrs.groups = filteredGroups;
              return { id: item.id, attributes: outAttrs };
            }

            const filteredAttrs: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(attrs)) {
              if (
                !rawFilter ||
                k.toUpperCase().includes(rawFilter) ||
                JSON.stringify(v).toUpperCase().includes(rawFilter)
              ) {
                filteredAttrs[k] = v;
              }
            }
            return {
              id: item.id,
              attributes: filteredAttrs,
            };
          })
          .filter(
            (entry) => !(rawFilter || groupFilter) || Object.keys(entry.attributes).length > 0,
          );

        return okResult(
          `Loaded Apple App Asset Library reference data (${referenceData.length} entry/entries)${rawFilter ? ` filtered by '${rawFilter}'` : ""}${groupFilter ? ` (group='${groupFilter}')` : ""}.`,
          {
            filter: rawFilter ?? null,
            deviceGroup: groupFilter ?? null,
            count: referenceData.length,
            referenceData,
          },
        );
      },
    },
  ];
}
