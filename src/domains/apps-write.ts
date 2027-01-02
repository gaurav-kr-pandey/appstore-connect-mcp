// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { expandHome } from "../config.js";
import { lintLocaleMetadata } from "../policy/linter.js";
import { runGuardedWrite } from "../security/write-gate.js";
import {
  okResult,
  type RegisteredToolSpec,
  resolveAppId,
  resolveTargetAppInfo,
} from "../tools/types.js";
import { normalizeLocalPack } from "./audit.js";

const appInfoLocUpdateSchema = z.object({
  locale: z.string().min(2).describe("BCP-47 locale (e.g. 'en-US')."),
  name: z
    .string()
    .optional()
    .describe("App Name (max 30 chars; checked against Guideline 5.2.5/2.3.7)."),
  subtitle: z
    .string()
    .optional()
    .describe("App Subtitle (max 30 chars; checked against Guideline 5.2.5/2.3.7)."),
  privacyPolicyUrl: z.string().optional().describe("HTTPS Privacy Policy URL."),
});

const writeGateSchema = {
  dryRun: z
    .boolean()
    .optional()
    .describe(
      "Preview planned changes & policy lint results without calling Apple write endpoints.",
    ),
  confirm: z.boolean().optional().describe("Must be strict JSON boolean true to execute writes."),
  reason: z.string().optional().describe("Human-readable reason recorded in the JSONL audit log."),
};

function normalizeCategoryId(input: string): string {
  return input
    .trim()
    .replace(/&/g, " AND ")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function createAppsWriteTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_update_app_info",
      toolset: "apps",
      isWrite: true,
      description:
        "Update App Info categories, content rights declaration, age rating declaration, and/or App Info localizations (name, subtitle, privacyPolicyUrl). Automatically lints name & subtitle against Apple Guidelines 5.2.5, 5.2.1, and 2.3.7 before writing.",
      annotations: {
        title: "Update App Info, Categories, Age Rating & Name/Subtitle",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        appInfoId: z
          .string()
          .optional()
          .describe(
            "Optional App Info UUID (auto-resolved to the editable/latest App Info if omitted).",
          ),
        primaryCategoryId: z
          .string()
          .optional()
          .describe(
            "Apple Category ID or human-readable name (e.g. 'PHOTO_AND_VIDEO', 'Photo & Video', 'PRODUCTIVITY').",
          ),
        secondaryCategoryId: z
          .string()
          .nullable()
          .optional()
          .describe("Secondary Category ID or human-readable name (or null to clear)."),
        contentRightsDeclaration: z
          .enum(["DOES_NOT_USE_THIRD_PARTY_CONTENT", "USES_THIRD_PARTY_CONTENT"])
          .optional()
          .describe("Third-party content rights declaration."),
        ageRatingAttributes: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Optional AgeRatingDeclaration attributes to PATCH."),
        localizations: z
          .array(appInfoLocUpdateSchema)
          .optional()
          .describe("App Info localizations (name, subtitle, privacyPolicyUrl) to upsert."),
        filePath: z
          .string()
          .optional()
          .describe(
            "Alternative path to a local metadata/locale pack JSON file (extracts locale, name, subtitle, privacyPolicyUrl).",
          ),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        let locs =
          (args.localizations as Array<z.infer<typeof appInfoLocUpdateSchema>> | undefined) ?? [];
        if (locs.length === 0 && args.filePath) {
          const p = expandHome(String(args.filePath));
          if (!existsSync(p)) throw new Error(`Metadata file not found: ${p}`);
          const pack = normalizeLocalPack(JSON.parse(readFileSync(p, "utf8")));
          locs = pack
            .filter(
              (item) =>
                item.name !== undefined ||
                item.subtitle !== undefined ||
                item.privacyPolicyUrl !== undefined,
            )
            .map((item) => ({
              locale: item.locale,
              ...(item.name != null ? { name: item.name } : {}),
              ...(item.subtitle != null ? { subtitle: item.subtitle } : {}),
              ...(item.privacyPolicyUrl != null ? { privacyPolicyUrl: item.privacyPolicyUrl } : {}),
            }));
        }

        // Pre-flight policy lint on all App Info localizations before any write
        if (locs.length > 0) {
          const lint = lintLocaleMetadata(locs, ctx.policy);
          if (!lint.passed) {
            throw new Error(
              `Policy lint blocked asc_update_app_info (${lint.errorCount} error(s)): ${lint.findings
                .filter((f) => f.severity === "error")
                .map((f) => `[${f.guideline}] ${f.locale}.${f.field}: ${f.message}`)
                .join("; ")}`,
            );
          }
        }

        const client = ctx.getClient();
        const infosDoc = await client.get<JsonApiDocument<JsonApiResource[]>>(
          `/v1/apps/${appId}/appInfos`,
          {
            include: "appInfoLocalizations,ageRatingDeclaration",
            "limit[appInfoLocalizations]": 50,
            limit: 10,
          },
        );
        const { targetInfo, localizationsByLocale: existingLocs } = resolveTargetAppInfo(infosDoc, {
          preferEditable: true,
          explicitAppInfoId: args.appInfoId as string | undefined,
        });
        if (!targetInfo) {
          throw new Error(`No App Info record found for app '${appId}'.`);
        }
        const ageRatingRef = targetInfo.relationships?.ageRatingDeclaration?.data as
          | { id?: string }
          | null
          | undefined;

        const plannedOps: Array<{ op: string; method: string; path: string; payload: unknown }> =
          [];

        if (args.primaryCategoryId !== undefined || args.secondaryCategoryId !== undefined) {
          const relationships: Record<string, { data: { type: string; id: string } | null }> = {};
          if (args.primaryCategoryId !== undefined) {
            relationships.primaryCategory = {
              data: {
                type: "appCategories",
                id: normalizeCategoryId(String(args.primaryCategoryId)),
              },
            };
          }
          if (args.secondaryCategoryId !== undefined) {
            relationships.secondaryCategory = {
              data:
                args.secondaryCategoryId === null
                  ? null
                  : {
                      type: "appCategories",
                      id: normalizeCategoryId(String(args.secondaryCategoryId)),
                    },
            };
          }
          plannedOps.push({
            op: "update_categories",
            method: "PATCH",
            path: `/v1/appInfos/${targetInfo.id}`,
            payload: { data: { type: "appInfos", id: targetInfo.id, relationships } },
          });
        }

        if (args.contentRightsDeclaration) {
          plannedOps.push({
            op: "update_content_rights",
            method: "PATCH",
            path: `/v1/apps/${appId}`,
            payload: {
              data: {
                type: "apps",
                id: appId,
                attributes: { contentRightsDeclaration: args.contentRightsDeclaration },
              },
            },
          });
        }

        if (
          args.ageRatingAttributes &&
          Object.keys(args.ageRatingAttributes as object).length > 0
        ) {
          if (!ageRatingRef?.id) {
            throw new Error(
              `Could not resolve ageRatingDeclaration ID for App Info '${targetInfo.id}'.`,
            );
          }
          plannedOps.push({
            op: "update_age_rating",
            method: "PATCH",
            path: `/v1/ageRatingDeclarations/${ageRatingRef.id}`,
            payload: {
              data: {
                type: "ageRatingDeclarations",
                id: ageRatingRef.id,
                attributes: args.ageRatingAttributes,
              },
            },
          });
        }

        for (const loc of locs) {
          const existing = existingLocs.get(loc.locale);
          const attributes: Record<string, unknown> = {};
          if (loc.name !== undefined) attributes.name = loc.name;
          if (loc.subtitle !== undefined) attributes.subtitle = loc.subtitle;
          if (loc.privacyPolicyUrl !== undefined)
            attributes.privacyPolicyUrl = loc.privacyPolicyUrl;

          if (existing) {
            plannedOps.push({
              op: `update_localization:${loc.locale}`,
              method: "PATCH",
              path: `/v1/appInfoLocalizations/${existing.id}`,
              payload: {
                data: { type: "appInfoLocalizations", id: existing.id, attributes },
              },
            });
          } else {
            if (!loc.name) {
              throw new Error(
                `Creating new App Info localization '${loc.locale}' requires 'name'.`,
              );
            }
            plannedOps.push({
              op: `create_localization:${loc.locale}`,
              method: "POST",
              path: "/v1/appInfoLocalizations",
              payload: {
                data: {
                  type: "appInfoLocalizations",
                  attributes: { locale: loc.locale, ...attributes },
                  relationships: {
                    appInfo: { data: { type: "appInfos", id: targetInfo.id } },
                  },
                },
              },
            });
          }
        }

        if (plannedOps.length === 0) {
          throw new Error("No App Info changes specified.");
        }

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_update_app_info",
          method: "PATCH",
          path: `/v1/appInfos/${targetInfo.id}`,
          resourceId: targetInfo.id,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ appId, appInfoId: targetInfo.id, operations: plannedOps }),
          execute: async () => {
            const applied: Array<{ op: string; status: number }> = [];
            try {
              for (const op of plannedOps) {
                const res = await client.requestJson({
                  method: op.method as "POST" | "PATCH",
                  path: op.path,
                  body: op.payload,
                });
                applied.push({ op: op.op, status: res.status });
              }
            } catch (err) {
              if (applied.length > 0) {
                const msg = err instanceof Error ? err.message : String(err);
                throw new Error(
                  `${msg} (Completed operations before error: ${applied.map((a) => a.op).join(", ")})`,
                );
              }
              throw err;
            }
            return { appId, appInfoId: targetInfo.id, applied };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run planned ${plannedOps.length} App Info operation(s) for app ${appId} (policy lint passed).`
            : `Applied ${plannedOps.length} App Info update(s) for app ${appId}.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_update_app_tag_visibility",
      toolset: "apps",
      isWrite: true,
      description:
        "Toggle an AppTag's visibility on the App Store (PATCH /v1/appTags/{id} using Apple's exact visibleInAppStore attribute).",
      annotations: {
        title: "Update App Tag Visibility",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        tagId: z.string().min(1).describe("AppTag resource ID (from asc_get_aso_catalog)."),
        visibleInAppStore: z
          .boolean()
          .describe("Whether this Apple-assigned tag is visible on the storefront."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const tagId = String(args.tagId);
        const visibleInAppStore = Boolean(args.visibleInAppStore);
        const path = `/v1/appTags/${tagId}`;
        const body = {
          data: {
            type: "appTags",
            id: tagId,
            attributes: { visibleInAppStore },
          },
        };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_update_app_tag_visibility",
          method: "PATCH",
          path,
          resourceId: tagId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ tagId, visibleInAppStore, body }),
          execute: async () => {
            const client = ctx.getClient();
            const doc = await client.patch<JsonApiDocument<JsonApiResource>>(path, body);
            return { tagId, visibleInAppStore, response: doc.data };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would set AppTag '${tagId}' visibleInAppStore=${String(visibleInAppStore)}.`
            : `Updated AppTag '${tagId}' visibleInAppStore=${String(visibleInAppStore)}.`,
          { dryRun, ...result },
        );
      },
    },
  ];
}
