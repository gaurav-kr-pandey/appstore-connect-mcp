// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { basename } from "node:path";
import { z } from "zod";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { expandHome } from "../config.js";
import { requireExplicitAck, runGuardedWrite } from "../security/write-gate.js";
import { okResult, type RegisteredToolSpec, resolveAppId } from "../tools/types.js";
import {
  type AppleUploadOperation,
  executeUploadOperations,
  pollAssetDeliveryState,
} from "../upload/chunked-uploader.js";
import { computeFileChecksums, inspectImageFile } from "../upload/media-inspector.js";

const writeGateSchema = {
  dryRun: z.boolean().optional().describe("Preview planned changes without writing to Apple."),
  confirm: z.boolean().optional().describe("Must be strict JSON boolean true to execute writes."),
  reason: z.string().optional().describe("Human-readable reason recorded in the JSONL audit log."),
};

const manualPriceEntrySchema = z.object({
  pricePointId: z
    .string()
    .min(1)
    .describe("Apple IAP Price Point ID (from asc_list_iap_price_points)."),
  territory: z
    .string()
    .min(3)
    .max(3)
    .optional()
    .describe(
      "Optional 3-letter Apple territory code (e.g. 'IND', 'BRA') for multi-territory PPP manual price overrides (defaults to baseTerritory).",
    ),
  startDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date.")
    .nullable()
    .optional()
    .describe(
      "Omit or null for the opening baseline price; set YYYY-MM-DD only for future scheduled changes.",
    ),
  endDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
});

const iapLocaleInputSchema = z.object({
  locale: z.string().min(2).describe("BCP-47 locale (e.g. 'es-MX')."),
  name: z.string().min(1).max(30).describe("Customer-facing IAP display name (max 30 chars)."),
  description: z
    .string()
    .min(1)
    .max(55)
    .describe("Customer-facing IAP description (max 55 chars)."),
});

export function createIapWriteTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_create_iap",
      toolset: "iap",
      isWrite: true,
      description:
        "Create a new In-App Purchase (v2). Warns clearly that productId is permanent and cannot be reused even if the IAP is later deleted.",
      annotations: {
        title: "Create In-App Purchase (v2)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        name: z.string().min(2).max(64).describe("Internal reference name in App Store Connect."),
        productId: z
          .string()
          .min(2)
          .describe("Permanent StoreKit product identifier (e.g. 'com.example.app.pro')."),
        inAppPurchaseType: z
          .enum(["CONSUMABLE", "NON_CONSUMABLE", "NON_RENEWING_SUBSCRIPTION"])
          .describe("In-App Purchase type."),
        reviewNote: z
          .string()
          .optional()
          .describe("Optional App Review note explaining how to test this IAP."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const body = {
          data: {
            type: "inAppPurchases",
            attributes: {
              name: args.name,
              productId: args.productId,
              inAppPurchaseType: args.inAppPurchaseType,
              ...(args.reviewNote ? { reviewNote: args.reviewNote } : {}),
            },
            relationships: { app: { data: { type: "apps", id: appId } } },
          },
        };

        const warning =
          "Apple productId identifiers are permanent and cannot be reused on your team once created (even if deleted).";

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_create_iap",
          method: "POST",
          path: "/v2/inAppPurchases",
          resourceId: appId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ appId, warning, body }),
          execute: async () => {
            const client = ctx.getClient();
            const doc = await client.post<JsonApiDocument<JsonApiResource>>(
              "/v2/inAppPurchases",
              body,
            );
            return {
              id: doc.data?.id,
              name: doc.data?.attributes?.name,
              productId: doc.data?.attributes?.productId,
              state: doc.data?.attributes?.state,
              warning,
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would create ${String(args.inAppPurchaseType)} IAP '${String(args.name)}' (${String(args.productId)}).`
            : `Created IAP '${String(args.name)}' (ID: ${String((result as { id?: string }).id ?? "")}).`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_update_iap",
      toolset: "iap",
      isWrite: true,
      description:
        "Update an In-App Purchase's internal reference name or App Review note. (Family Sharing is intentionally isolated to asc_enable_iap_family_sharing.)",
      annotations: {
        title: "Update In-App Purchase Reference Name & Review Note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        iapId: z.string().min(1).describe("In-App Purchase v2 numeric ID."),
        name: z.string().min(2).max(64).optional(),
        reviewNote: z.string().optional(),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const iapId = String(args.iapId);
        const attributes: Record<string, unknown> = {};
        if (args.name !== undefined) attributes.name = args.name;
        if (args.reviewNote !== undefined) attributes.reviewNote = args.reviewNote;
        if (Object.keys(attributes).length === 0) {
          throw new Error("Provide at least one of 'name' or 'reviewNote'.");
        }

        const path = `/v2/inAppPurchases/${iapId}`;
        const body = { data: { type: "inAppPurchases", id: iapId, attributes } };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_update_iap",
          method: "PATCH",
          path,
          resourceId: iapId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ iapId, body }),
          execute: async () => {
            const client = ctx.getClient();
            const doc = await client.patch<JsonApiDocument<JsonApiResource>>(path, body);
            return {
              id: doc.data?.id ?? iapId,
              name: doc.data?.attributes?.name,
              reviewNote: doc.data?.attributes?.reviewNote,
              state: doc.data?.attributes?.state,
            };
          },
        });

        return okResult(
          dryRun ? `Dry-run: would update IAP '${iapId}'.` : `Updated IAP '${iapId}'.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_upsert_iap_localization",
      toolset: "iap",
      isWrite: true,
      description:
        "Create or update an In-App Purchase localization (display name <= 30 chars, description <= 55 chars).",
      annotations: {
        title: "Create or Update IAP Localization",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        iapId: z.string().min(1).describe("In-App Purchase v2 numeric ID."),
        locale: z.string().min(2).describe("BCP-47 locale (e.g. 'en-US')."),
        name: z
          .string()
          .min(1)
          .max(30)
          .describe("Customer-facing IAP display name (max 30 chars)."),
        description: z
          .string()
          .min(1)
          .max(55)
          .describe("Customer-facing IAP description (max 55 chars)."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const iapId = String(args.iapId);
        const locale = String(args.locale);
        const client = ctx.getClient();

        const existingDoc = await client.get<JsonApiDocument<JsonApiResource[]>>(
          `/v2/inAppPurchases/${iapId}/inAppPurchaseLocalizations`,
          { limit: 100 },
        );
        const existing = (Array.isArray(existingDoc.data) ? existingDoc.data : []).find(
          (l) => l.attributes?.locale === locale,
        );

        const method = existing ? "PATCH" : "POST";
        const path = existing
          ? `/v1/inAppPurchaseLocalizations/${existing.id}`
          : "/v1/inAppPurchaseLocalizations";
        const body = existing
          ? {
              data: {
                type: "inAppPurchaseLocalizations",
                id: existing.id,
                attributes: { name: args.name, description: args.description },
              },
            }
          : {
              data: {
                type: "inAppPurchaseLocalizations",
                attributes: { locale, name: args.name, description: args.description },
                relationships: {
                  inAppPurchaseV2: { data: { type: "inAppPurchases", id: iapId } },
                },
              },
            };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_upsert_iap_localization",
          method,
          path,
          resourceId: existing?.id ?? iapId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ iapId, locale, action: existing ? "update" : "create", body }),
          execute: async () => {
            const res = await client.requestJson<JsonApiDocument<JsonApiResource>>({
              method,
              path,
              body,
            });
            return {
              id: res.data.data?.id ?? existing?.id,
              iapId,
              locale,
              action: existing ? "updated" : "created",
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would ${existing ? "update" : "create"} IAP localization '${locale}' on IAP '${iapId}'.`
            : `${existing ? "Updated" : "Created"} IAP localization '${locale}' on IAP '${iapId}'.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_set_iap_availability",
      toolset: "iap",
      isWrite: true,
      description:
        "Configure territory availability for an In-App Purchase (required BEFORE setting an IAP price schedule). Supports specifying territoryIds or allTerritories=true.",
      annotations: {
        title: "Set IAP Territory Availability",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        iapId: z.string().min(1).describe("In-App Purchase v2 numeric ID."),
        availableInNewTerritories: z
          .boolean()
          .default(true)
          .describe("Automatically enable in future Apple territories (default true)."),
        territoryIds: z
          .array(z.string().min(3))
          .optional()
          .describe("Explicit 3-letter territory IDs (e.g. ['USA', 'GBR', 'IND'])."),
        allTerritories: z
          .boolean()
          .optional()
          .describe("Set true to automatically fetch and enable all active Apple territories."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const iapId = String(args.iapId);
        const client = ctx.getClient();
        let territories = (args.territoryIds as string[] | undefined)?.map((t) => t.toUpperCase());

        if ((!territories || territories.length === 0) && args.allTerritories === true) {
          const tPage = await client.paginate({
            path: "/v1/territories",
            query: { limit: 200 },
            maxItems: 300,
          });
          territories = tPage.items.map((t) => t.id);
        }
        if (!territories || territories.length === 0) {
          throw new Error("Provide either 'territoryIds' (non-empty) or 'allTerritories: true'.");
        }

        const body = {
          data: {
            type: "inAppPurchaseAvailabilities",
            attributes: { availableInNewTerritories: args.availableInNewTerritories !== false },
            relationships: {
              inAppPurchase: { data: { type: "inAppPurchases", id: iapId } },
              availableTerritories: {
                data: territories.map((id) => ({ type: "territories", id })),
              },
            },
          },
        };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_set_iap_availability",
          method: "POST",
          path: "/v1/inAppPurchaseAvailabilities",
          resourceId: iapId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({
            iapId,
            availableInNewTerritories: args.availableInNewTerritories !== false,
            territoryCount: territories.length,
            sampleTerritories: territories.slice(0, 10),
          }),
          execute: async () => {
            const doc = await client.post<JsonApiDocument<JsonApiResource>>(
              "/v1/inAppPurchaseAvailabilities",
              body,
            );
            return {
              id: doc.data?.id,
              iapId,
              territoryCount: territories.length,
              availableInNewTerritories: args.availableInNewTerritories !== false,
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would set availability on IAP '${iapId}' across ${territories.length} territory(ies).`
            : `Set availability on IAP '${iapId}' across ${territories.length} territory(ies).`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_set_iap_price_schedule",
      toolset: "iap",
      isWrite: true,
      description:
        "Replace an In-App Purchase price schedule (baseTerritory + manualPrices). Pre-checks availability, enforces undated opening baseline price, and requires acknowledgeReplacesAll=true.",
      annotations: {
        title: "Set IAP Price Schedule (Whole Replace)",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        iapId: z.string().min(1).describe("In-App Purchase v2 numeric ID."),
        baseTerritory: z
          .string()
          .default("USA")
          .describe("3-letter Apple base territory (default 'USA')."),
        manualPrices: z
          .array(manualPriceEntrySchema)
          .min(1)
          .describe("Manual price entries (opening baseline entry must omit startDate)."),
        acknowledgeReplacesAll: z
          .boolean()
          .optional()
          .describe(
            "Required true for live execution: confirms replacing the IAP's entire price schedule.",
          ),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const iapId = String(args.iapId);
        const baseTerritory = String(args.baseTerritory ?? "USA").toUpperCase();
        const manualPrices = args.manualPrices as Array<z.infer<typeof manualPriceEntrySchema>>;

        // Apple rule: opening baseline price must omit startDate (for baseTerritory when territories are specified)
        const hasBaseBaseline = manualPrices.some(
          (p) => !p.startDate && (!p.territory || p.territory.toUpperCase() === baseTerritory),
        );
        if (!hasBaseBaseline) {
          throw new Error(
            `Invalid manualPrices: at least one opening baseline entry for baseTerritory '${baseTerritory}' must omit startDate (Apple rejects price schedules without an undated base-territory baseline).`,
          );
        }
        const territoriesTargeted = Array.from(
          new Set([
            baseTerritory,
            ...manualPrices.map((p) => (p.territory ?? baseTerritory).toUpperCase()),
          ]),
        );

        const client = ctx.getClient();
        // Availability-first pre-check
        const iapDoc = await client.get<JsonApiDocument<JsonApiResource>>(
          `/v2/inAppPurchases/${iapId}`,
          { include: "inAppPurchaseAvailability" },
        );
        const hasAvailability =
          Boolean(iapDoc.data?.relationships?.inAppPurchaseAvailability?.data) ||
          (iapDoc.included ?? []).some((i) => i.type === "inAppPurchaseAvailabilities");
        if (!hasAvailability) {
          throw new Error(
            `IAP '${iapId}' has no territory availability configured yet. Run asc_set_iap_availability first before setting pricing.`,
          );
        }

        const inlineIds = manualPrices.map((_, idx) => `\${iap-price-${idx}}`);
        const body = {
          data: {
            type: "inAppPurchasePriceSchedules",
            relationships: {
              inAppPurchase: { data: { type: "inAppPurchases", id: iapId } },
              baseTerritory: { data: { type: "territories", id: baseTerritory } },
              manualPrices: {
                data: inlineIds.map((id) => ({ type: "inAppPurchasePrices", id })),
              },
            },
          },
          included: [
            { type: "territories", id: baseTerritory },
            ...manualPrices.map((p, idx) => ({
              type: "inAppPurchasePrices",
              id: inlineIds[idx],
              attributes: {
                ...(p.startDate ? { startDate: p.startDate } : {}),
                ...(p.endDate ? { endDate: p.endDate } : {}),
              },
              relationships: {
                inAppPurchaseV2: { data: { type: "inAppPurchases", id: iapId } },
                inAppPurchasePricePoint: {
                  data: { type: "inAppPurchasePricePoints", id: p.pricePointId },
                },
              },
            })),
          ],
        };

        if (args.dryRun !== true) {
          requireExplicitAck(
            args.acknowledgeReplacesAll,
            "acknowledgeReplacesAll",
            "POST /v1/inAppPurchasePriceSchedules replaces the entire manual price schedule for this IAP.",
          );
        }

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_set_iap_price_schedule",
          method: "POST",
          path: "/v1/inAppPurchasePriceSchedules",
          resourceId: iapId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ iapId, baseTerritory, territoriesTargeted, manualPrices, body }),
          execute: async () => {
            const doc = await client.post<JsonApiDocument<JsonApiResource>>(
              "/v1/inAppPurchasePriceSchedules",
              body,
            );
            return {
              id: doc.data?.id,
              iapId,
              baseTerritory,
              territoriesTargeted,
              priceCount: manualPrices.length,
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would set ${manualPrices.length} manual price(s) on IAP '${iapId}' (base=${baseTerritory}).`
            : `Updated price schedule on IAP '${iapId}' (${manualPrices.length} manual price(s), base=${baseTerritory}).`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_upload_iap_review_screenshot",
      toolset: "iap",
      isWrite: true,
      description:
        "Upload an In-App Purchase App Review screenshot (to-one delete-before-replace, opaque-RGB validation, chunked MD5 upload, and poll until assetDeliveryState=COMPLETE).",
      annotations: {
        title: "Upload IAP App Review Screenshot",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        iapId: z.string().min(1).describe("In-App Purchase v2 numeric ID."),
        filePath: z.string().min(1).describe("Local path to PNG or JPEG screenshot."),
        allowAlpha: z.boolean().optional(),
        ...writeGateSchema,
      },
      async handler(args, ctx, progress) {
        const iapId = String(args.iapId);
        const filePath = expandHome(String(args.filePath));
        const info = inspectImageFile(filePath);
        if (info.hasAlpha && args.allowAlpha !== true) {
          throw new Error(
            `IAP review screenshot '${basename(filePath)}' has an alpha channel. Flatten to opaque RGB first.`,
          );
        }
        const checksums = await computeFileChecksums(filePath);
        const client = ctx.getClient();

        const existingDoc = await client.get<JsonApiDocument<JsonApiResource>>(
          `/v2/inAppPurchases/${iapId}`,
          { include: "appStoreReviewScreenshot" },
        );
        const iapState = String(existingDoc.data?.attributes?.state ?? "UNKNOWN");
        if (iapState === "WAITING_FOR_REVIEW" || iapState === "IN_REVIEW") {
          throw new Error(
            `Cannot replace review screenshot while IAP '${iapId}' is locked in '${iapState}'. Wait for review completion or cancel the active review submission first.`,
          );
        }
        const existingSs = (existingDoc.included ?? []).find(
          (i) => i.type === "inAppPurchaseAppStoreReviewScreenshots",
        );

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_upload_iap_review_screenshot",
          method: "POST",
          path: "/v1/inAppPurchaseAppStoreReviewScreenshots",
          resourceId: iapId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({
            iapId,
            fileName: basename(filePath),
            inspection: info,
            md5: checksums.md5,
            willDeleteExistingScreenshotId: existingSs?.id ?? null,
          }),
          execute: async () => {
            if (existingSs?.id) {
              await client.delete(`/v1/inAppPurchaseAppStoreReviewScreenshots/${existingSs.id}`);
            }

            try {
              const reserved = await client.post<JsonApiDocument<JsonApiResource>>(
                "/v1/inAppPurchaseAppStoreReviewScreenshots",
                {
                  data: {
                    type: "inAppPurchaseAppStoreReviewScreenshots",
                    attributes: { fileName: basename(filePath), fileSize: checksums.fileSize },
                    relationships: {
                      inAppPurchaseV2: { data: { type: "inAppPurchases", id: iapId } },
                    },
                  },
                },
              );
              const ssId = reserved.data?.id;
              if (!ssId) throw new Error("Apple did not return IAP review screenshot ID.");

              const uploadOps = (reserved.data?.attributes?.uploadOperations ??
                []) as AppleUploadOperation[];
              const uploadStats = await executeUploadOperations({
                client,
                filePath,
                uploadOperations: uploadOps,
                progress,
                label: basename(filePath),
              });

              await client.patch(`/v1/inAppPurchaseAppStoreReviewScreenshots/${ssId}`, {
                data: {
                  type: "inAppPurchaseAppStoreReviewScreenshots",
                  id: ssId,
                  attributes: { uploaded: true, sourceFileChecksum: checksums.md5 },
                },
              });

              const polled = await pollAssetDeliveryState({
                client,
                getPath: `/v1/inAppPurchaseAppStoreReviewScreenshots/${ssId}`,
                timeoutSeconds: 180,
                intervalSeconds: 3,
                progress,
                label: basename(filePath),
              });

              return {
                iapId,
                screenshotId: ssId,
                replacedPreviousId: existingSs?.id ?? null,
                deliveryState: polled.state,
                chunksUploaded: uploadStats.chunksUploaded,
              };
            } catch (err) {
              if (existingSs?.id) {
                const msg = err instanceof Error ? err.message : String(err);
                throw new Error(
                  `${msg} (Recovery note: previous review screenshot '${existingSs.id}' was already deleted on IAP '${iapId}'; re-run asc_upload_iap_review_screenshot to upload a replacement.)`,
                );
              }
              throw err;
            }
          },
        });

        return okResult(
          dryRun
            ? `Dry-run validated IAP review screenshot '${basename(filePath)}' (${info.width}x${info.height}).`
            : `Uploaded IAP review screenshot '${basename(filePath)}' -> ${String((result as { deliveryState?: string }).deliveryState)}.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_enable_iap_family_sharing",
      toolset: "iap",
      isWrite: true,
      description:
        "Enable Family Sharing on a Non-Consumable In-App Purchase (IRREVERSIBLE once approved). Pre-checks review-lock state and requires acknowledgeIrreversible=true.",
      annotations: {
        title: "Enable IAP Family Sharing (Irreversible)",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        iapId: z.string().min(1).describe("In-App Purchase v2 numeric ID."),
        acknowledgeIrreversible: z
          .boolean()
          .optional()
          .describe(
            "Required true for live execution: confirms Family Sharing cannot be turned off once enabled.",
          ),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const iapId = String(args.iapId);
        const client = ctx.getClient();
        const doc = await client.get<JsonApiDocument<JsonApiResource>>(
          `/v2/inAppPurchases/${iapId}`,
        );
        const iap = doc.data;
        if (!iap) throw new Error(`IAP '${iapId}' not found.`);

        const state = String(iap.attributes?.state ?? "UNKNOWN");
        if (iap.attributes?.familySharable === true) {
          return okResult(`IAP '${iapId}' already has Family Sharing enabled (no-op).`, {
            iapId,
            state,
            familySharable: true,
            alreadyEnabled: true,
          });
        }
        if (state === "WAITING_FOR_REVIEW" || state === "IN_REVIEW") {
          throw new Error(
            `Cannot enable Family Sharing while IAP '${iapId}' is locked in '${state}'. Wait for approval (with MANUAL release) or explicitly cancel the review submission first.`,
          );
        }

        if (args.dryRun !== true) {
          requireExplicitAck(
            args.acknowledgeIrreversible,
            "acknowledgeIrreversible",
            "Enabling Family Sharing on an In-App Purchase is irreversible and cannot be disabled once active.",
          );
        }

        const path = `/v2/inAppPurchases/${iapId}`;
        const body = {
          data: { type: "inAppPurchases", id: iapId, attributes: { familySharable: true } },
        };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_enable_iap_family_sharing",
          method: "PATCH",
          path,
          resourceId: iapId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ iapId, currentState: state, body }),
          execute: async () => {
            await client.patch(path, body);
            return { iapId, familySharable: true };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would permanently enable Family Sharing on IAP '${iapId}' (state=${state}).`
            : `Enabled Family Sharing on IAP '${iapId}'.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_upsert_promoted_iap",
      toolset: "iap",
      isWrite: true,
      description:
        "Create or update a Promoted In-App Purchase on an app. Always reminds that your binary must handle StoreKit PurchaseIntent.intents / shouldAddStorePayment before enabling storefront promotion.",
      annotations: {
        title: "Create or Update Promoted In-App Purchase",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID (required when creating)."),
        promotedPurchaseId: z
          .string()
          .optional()
          .describe("Existing Promoted Purchase ID to update."),
        inAppPurchaseId: z
          .string()
          .optional()
          .describe("IAP v2 ID (provide either inAppPurchaseId or subscriptionId when creating)."),
        subscriptionId: z
          .string()
          .optional()
          .describe(
            "Auto-Renewable Subscription ID (provide either subscriptionId or inAppPurchaseId when creating).",
          ),
        visibleForAllUsers: z
          .boolean()
          .describe("Whether visible to all users on the App Store product page."),
        enabled: z.boolean().optional().describe("Whether promotion is enabled."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const promoId = args.promotedPurchaseId as string | undefined;
        const complianceWarning =
          "Apple requires apps with Promoted IAPs to implement StoreKit 2 PurchaseIntent.intents (or SKPaymentTransactionObserver paymentQueue:shouldAddStorePayment:for:) and upload 1024x1024 promotional artwork.";

        const method = promoId ? "PATCH" : "POST";
        const path = promoId ? `/v1/promotedPurchases/${promoId}` : "/v1/promotedPurchases";
        const appId = promoId
          ? undefined
          : await resolveAppId(args.appId as string | undefined, ctx);
        const iapTargetId = (args.inAppPurchaseId as string | undefined)?.trim();
        const subTargetId = (args.subscriptionId as string | undefined)?.trim();
        if (!promoId) {
          if (Boolean(iapTargetId) === Boolean(subTargetId)) {
            throw new Error(
              "Provide exactly one of 'inAppPurchaseId' or 'subscriptionId' when creating a new Promoted Purchase.",
            );
          }
        }

        const body = promoId
          ? {
              data: {
                type: "promotedPurchases",
                id: promoId,
                attributes: {
                  visibleForAllUsers: args.visibleForAllUsers,
                  ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
                },
              },
            }
          : {
              data: {
                type: "promotedPurchases",
                attributes: {
                  visibleForAllUsers: args.visibleForAllUsers,
                  ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
                },
                relationships: {
                  app: { data: { type: "apps", id: appId } },
                  ...(iapTargetId
                    ? {
                        inAppPurchaseV2: {
                          data: { type: "inAppPurchases", id: iapTargetId },
                        },
                      }
                    : {
                        subscription: {
                          data: { type: "subscriptions", id: subTargetId as string },
                        },
                      }),
                },
              },
            };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_upsert_promoted_iap",
          method,
          path,
          resourceId: promoId ?? appId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ method, path, complianceWarning, body }),
          execute: async () => {
            const client = ctx.getClient();
            const res = await client.requestJson<JsonApiDocument<JsonApiResource>>({
              method,
              path,
              body,
            });
            return {
              id: res.data.data?.id ?? promoId,
              state: res.data.data?.attributes?.state,
              complianceWarning,
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would ${promoId ? "update" : "create"} Promoted IAP.`
            : `${promoId ? "Updated" : "Created"} Promoted IAP (ID: ${String((result as { id?: string }).id ?? "")}).`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_delete_promoted_iap",
      toolset: "iap",
      isWrite: true,
      description:
        "Delete a Promoted In-App Purchase record (useful for clearing draft promotedPurchases stuck in MISSING_METADATA).",
      annotations: {
        title: "Delete Promoted In-App Purchase",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        promotedPurchaseId: z.string().min(1).describe("Promoted Purchase UUID to delete."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const promoId = String(args.promotedPurchaseId);
        const path = `/v1/promotedPurchases/${promoId}`;

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_delete_promoted_iap",
          method: "DELETE",
          path,
          resourceId: promoId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ promotedPurchaseId: promoId, path }),
          execute: async () => {
            const client = ctx.getClient();
            await client.delete(path);
            return { promotedPurchaseId: promoId, deleted: true };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would delete Promoted IAP '${promoId}'.`
            : `Deleted Promoted IAP '${promoId}'.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_sync_iap_localizations",
      toolset: "iap",
      isWrite: true,
      description:
        "Batch upsert 1..N In-App Purchase localizations (display name <= 30 chars, description <= 55 chars) with dryRun diff preview and per-locale error isolation.",
      annotations: {
        title: "Batch Sync In-App Purchase Localizations",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        iapId: z.string().min(1).describe("In-App Purchase v2 numeric ID."),
        localizations: z
          .array(iapLocaleInputSchema)
          .min(1)
          .describe("Array of IAP localizations to create or update."),
        ...writeGateSchema,
      },
      async handler(args, ctx, progress) {
        const iapId = String(args.iapId);
        const items = args.localizations as Array<z.infer<typeof iapLocaleInputSchema>>;
        const client = ctx.getClient();

        const existingDoc = await client.get<JsonApiDocument<JsonApiResource[]>>(
          `/v2/inAppPurchases/${iapId}/inAppPurchaseLocalizations`,
          { limit: 100 },
        );
        const existingByLocale = new Map<string, JsonApiResource>();
        for (const loc of Array.isArray(existingDoc.data) ? existingDoc.data : []) {
          if (typeof loc.attributes?.locale === "string") {
            existingByLocale.set(loc.attributes.locale, loc);
          }
        }

        const plan = items.map((item) => {
          const existing = existingByLocale.get(item.locale);
          if (!existing) {
            return { locale: item.locale, action: "create" as const, item };
          }
          const sameName = String(existing.attributes?.name ?? "") === item.name;
          const sameDesc = String(existing.attributes?.description ?? "") === item.description;
          if (sameName && sameDesc) {
            return {
              locale: item.locale,
              action: "unchanged" as const,
              existingId: existing.id,
              item,
            };
          }
          return { locale: item.locale, action: "update" as const, existingId: existing.id, item };
        });

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_sync_iap_localizations",
          method: "PATCH",
          path: `/v2/inAppPurchases/${iapId}/inAppPurchaseLocalizations`,
          resourceId: iapId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({
            iapId,
            plan: plan.map((p) => ({ locale: p.locale, action: p.action })),
          }),
          execute: async () => {
            const created: string[] = [];
            const updated: string[] = [];
            const unchanged: string[] = [];
            const failed: Array<{ locale: string; error: string }> = [];
            const actionable = plan.filter((p) => p.action !== "unchanged");
            let done = 0;

            for (const op of plan) {
              if (op.action === "unchanged") {
                unchanged.push(op.locale);
                continue;
              }
              try {
                if (op.action === "create") {
                  await client.post("/v1/inAppPurchaseLocalizations", {
                    data: {
                      type: "inAppPurchaseLocalizations",
                      attributes: {
                        locale: op.item.locale,
                        name: op.item.name,
                        description: op.item.description,
                      },
                      relationships: {
                        inAppPurchaseV2: { data: { type: "inAppPurchases", id: iapId } },
                      },
                    },
                  });
                  created.push(op.locale);
                } else if (op.existingId) {
                  await client.patch(`/v1/inAppPurchaseLocalizations/${op.existingId}`, {
                    data: {
                      type: "inAppPurchaseLocalizations",
                      id: op.existingId,
                      attributes: { name: op.item.name, description: op.item.description },
                    },
                  });
                  updated.push(op.locale);
                }
              } catch (err) {
                failed.push({
                  locale: op.locale,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
              done += 1;
              await progress.report(done, actionable.length, `Synced IAP locale ${op.locale}`);
            }

            return { iapId, created, updated, unchanged, failed };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run IAP localization plan for '${iapId}': ${plan.filter((p) => p.action === "create").length} create, ${plan.filter((p) => p.action === "update").length} update, ${plan.filter((p) => p.action === "unchanged").length} unchanged.`
            : `Synced IAP localizations for '${iapId}': ${(result as { created: string[] }).created.length} created, ${(result as { updated: string[] }).updated.length} updated, ${(result as { unchanged: string[] }).unchanged.length} unchanged, ${(result as { failed: unknown[] }).failed.length} failed.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_upload_iap_promotional_image",
      toolset: "iap",
      isWrite: true,
      description:
        "Upload a 1024x1024 opaque RGB promotional artwork image for a Promoted In-App Purchase (/v1/inAppPurchaseImages): validates dimensions & zero alpha locally, streams chunked PUT upload, commits MD5, and polls until UPLOAD_COMPLETE / PREPARE_FOR_SUBMISSION / APPROVED.",
      annotations: {
        title: "Upload Promoted IAP 1024x1024 Promotional Artwork",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        iapId: z.string().min(1).describe("In-App Purchase v2 numeric ID."),
        filePath: z
          .string()
          .min(1)
          .describe("Local path to opaque 1024x1024 PNG or JPEG promotional card."),
        allowAlpha: z.boolean().optional().describe("Override opaque-RGB check (not recommended)."),
        allowNonStandardDimensions: z
          .boolean()
          .optional()
          .describe("Override Apple's 1024x1024 pixel dimension check (not recommended)."),
        ...writeGateSchema,
      },
      async handler(args, ctx, progress) {
        const iapId = String(args.iapId);
        const filePath = expandHome(String(args.filePath));
        const info = inspectImageFile(filePath);
        if (info.hasAlpha && args.allowAlpha !== true) {
          throw new Error(
            `Promoted IAP artwork '${basename(filePath)}' contains an alpha channel. Flatten to opaque RGB first.`,
          );
        }
        if (
          args.allowNonStandardDimensions !== true &&
          (info.width !== 1024 || info.height !== 1024)
        ) {
          throw new Error(
            `Promoted IAP artwork '${basename(filePath)}' is ${info.width}x${info.height}px. Apple requires exactly 1024x1024px.`,
          );
        }
        const checksums = await computeFileChecksums(filePath);
        const client = ctx.getClient();

        const existingDoc = await client.get<JsonApiDocument<JsonApiResource>>(
          `/v2/inAppPurchases/${iapId}`,
          { include: "images" },
        );
        const iapState = String(existingDoc.data?.attributes?.state ?? "UNKNOWN");
        if (iapState === "WAITING_FOR_REVIEW" || iapState === "IN_REVIEW") {
          throw new Error(
            `Cannot replace promotional image while IAP '${iapId}' is locked in '${iapState}'.`,
          );
        }
        const existingImg = (existingDoc.included ?? []).find(
          (i) => i.type === "inAppPurchaseImages",
        );

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_upload_iap_promotional_image",
          method: "POST",
          path: "/v1/inAppPurchaseImages",
          resourceId: iapId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({
            iapId,
            fileName: basename(filePath),
            inspection: info,
            md5: checksums.md5,
            existingImageId: existingImg?.id ?? null,
          }),
          execute: async () => {
            const reserved = await client.post<JsonApiDocument<JsonApiResource>>(
              "/v1/inAppPurchaseImages",
              {
                data: {
                  type: "inAppPurchaseImages",
                  attributes: { fileName: basename(filePath), fileSize: checksums.fileSize },
                  relationships: {
                    inAppPurchase: { data: { type: "inAppPurchases", id: iapId } },
                  },
                },
              },
            );
            const imgId = reserved.data?.id;
            if (!imgId) throw new Error("Apple did not return inAppPurchaseImage ID.");

            const uploadOps = (reserved.data?.attributes?.uploadOperations ??
              []) as AppleUploadOperation[];
            const uploadStats = await executeUploadOperations({
              client,
              filePath,
              uploadOperations: uploadOps,
              progress,
              label: basename(filePath),
            });

            await client.patch(`/v1/inAppPurchaseImages/${imgId}`, {
              data: {
                type: "inAppPurchaseImages",
                id: imgId,
                attributes: { uploaded: true, sourceFileChecksum: checksums.md5 },
              },
            });

            // Poll /v1/inAppPurchaseImages/{id} until state leaves AWAITING_UPLOAD
            const readyStates = new Set([
              "UPLOAD_COMPLETE",
              "PREPARE_FOR_SUBMISSION",
              "WAITING_FOR_REVIEW",
              "APPROVED",
            ]);
            let finalState = "UPLOAD_COMPLETE";
            for (let poll = 1; poll <= 20; poll++) {
              const checkDoc = await client.get<JsonApiDocument<JsonApiResource>>(
                `/v1/inAppPurchaseImages/${imgId}`,
              );
              const st = String(checkDoc.data?.attributes?.state ?? "UNKNOWN");
              finalState = st;
              await progress.report(poll, 20, `Promoted IAP image state: ${st}`);
              if (readyStates.has(st)) break;
              if (st === "FAILED" || st === "REJECTED") {
                throw new Error(`Promoted IAP image processing ended in '${st}'.`);
              }
              await new Promise((r) => setTimeout(r, 2000));
            }

            return {
              iapId,
              imageId: imgId,
              state: finalState,
              chunksUploaded: uploadStats.chunksUploaded,
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run validated 1024x1024 Promoted IAP artwork '${basename(filePath)}'.`
            : `Uploaded Promoted IAP artwork '${basename(filePath)}' -> ${String((result as { state?: string }).state)} (ID: ${String((result as { imageId?: string }).imageId)}).`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_reorder_promoted_iaps",
      toolset: "iap",
      isWrite: true,
      description:
        "Set the exact storefront display order for Promoted In-App Purchases on an app (PATCH /v1/apps/{id}/relationships/promotedPurchases).",
      annotations: {
        title: "Reorder Promoted In-App Purchases",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        orderedPromotedPurchaseIds: z
          .array(z.string().min(1))
          .min(1)
          .describe("Complete ordered list of Promoted Purchase IDs in storefront display order."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const ids = args.orderedPromotedPurchaseIds as string[];
        const path = `/v1/apps/${appId}/relationships/promotedPurchases`;
        const body = {
          data: ids.map((id) => ({ type: "promotedPurchases", id })),
        };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_reorder_promoted_iaps",
          method: "PATCH",
          path,
          resourceId: appId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ appId, orderedPromotedPurchaseIds: ids, body }),
          execute: async () => {
            const client = ctx.getClient();
            await client.patch(path, body);
            return { appId, orderedPromotedPurchaseIds: ids };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would reorder ${ids.length} Promoted IAP(s) on app ${appId}.`
            : `Reordered ${ids.length} Promoted IAP(s) on app ${appId}.`,
          { dryRun, ...result },
        );
      },
    },
  ];
}
