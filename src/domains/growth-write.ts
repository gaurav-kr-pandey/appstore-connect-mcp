// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { runGuardedWrite } from "../security/write-gate.js";
import { okResult, type RegisteredToolSpec, resolveAppId } from "../tools/types.js";

const writeGateSchema = {
  dryRun: z.boolean().optional().describe("Preview planned changes without writing to Apple."),
  confirm: z.boolean().optional().describe("Must be strict JSON boolean true to execute writes."),
  reason: z.string().optional().describe("Human-readable reason recorded in the JSONL audit log."),
};

export function createGrowthWriteTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_reply_customer_review",
      toolset: "growth",
      isWrite: true,
      description:
        "Publish/update a developer reply to an App Store customer review (POST /v1/customerReviewResponses) or delete an existing reply (DELETE /v1/customerReviewResponses/{id}).",
      annotations: {
        title: "Reply to or Delete Customer Review Response",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        reviewId: z
          .string()
          .optional()
          .describe("Customer Review UUID (required when creating/updating a reply)."),
        responseBody: z
          .string()
          .min(1)
          .max(5970)
          .optional()
          .describe("Public developer reply text."),
        deleteResponseId: z
          .string()
          .optional()
          .describe("Provide an existing customerReviewResponse UUID to delete the reply instead."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const deleteId = args.deleteResponseId as string | undefined;
        if (deleteId) {
          const path = `/v1/customerReviewResponses/${deleteId}`;
          const { dryRun, result } = await runGuardedWrite({
            tool: "asc_reply_customer_review",
            method: "DELETE",
            path,
            resourceId: deleteId,
            dryRun: args.dryRun === true,
            confirm: args.confirm,
            reason: args.reason,
            auditLogger: ctx.auditLogger,
            preview: () => ({ deleteResponseId: deleteId }),
            execute: async () => {
              const client = ctx.getClient();
              await client.delete(path);
              return { deleteResponseId: deleteId, deleted: true };
            },
          });
          return okResult(
            dryRun
              ? `Dry-run: would delete customer review response '${deleteId}'.`
              : `Deleted customer review response '${deleteId}'.`,
            { dryRun, ...result },
          );
        }

        const reviewId = args.reviewId as string | undefined;
        const responseBody = args.responseBody as string | undefined;
        if (!reviewId || !responseBody) {
          throw new Error("Provide both 'reviewId' and 'responseBody' (or 'deleteResponseId').");
        }

        const body = {
          data: {
            type: "customerReviewResponses",
            attributes: { responseBody },
            relationships: { review: { data: { type: "customerReviews", id: reviewId } } },
          },
        };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_reply_customer_review",
          method: "POST",
          path: "/v1/customerReviewResponses",
          resourceId: reviewId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ reviewId, responseBody, body }),
          execute: async () => {
            const client = ctx.getClient();
            const doc = await client.post<JsonApiDocument<JsonApiResource>>(
              "/v1/customerReviewResponses",
              body,
            );
            return {
              id: doc.data?.id,
              reviewId,
              state: doc.data?.attributes?.state ?? "PENDING_PUBLISH",
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would publish developer reply to review '${reviewId}'.`
            : `Published developer reply to review '${reviewId}' (ID: ${String((result as { id?: string }).id ?? "")}).`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_update_accessibility_declaration",
      toolset: "growth",
      isWrite: true,
      description:
        "Create, update, or publish an Accessibility Nutrition Label declaration (Dark Interface, Sufficient Contrast, Reduced Motion, VoiceOver, Voice Control, Captions, Larger Text, etc.).",
      annotations: {
        title: "Create, Update, or Publish Accessibility Declaration",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID (required when creating)."),
        declarationId: z
          .string()
          .optional()
          .describe("Existing accessibilityDeclaration UUID to update/publish (omit to create)."),
        deviceFamily: z
          .enum(["IPHONE", "IPAD", "APPLE_TV", "APPLE_WATCH", "MAC", "VISION"])
          .optional()
          .describe("Required when creating a new declaration."),
        publish: z
          .boolean()
          .optional()
          .describe(
            "Set true on update to publish the Accessibility Nutrition Label on the App Store.",
          ),
        supportsAudioDescriptions: z.boolean().optional(),
        supportsCaptions: z.boolean().optional(),
        supportsDarkInterface: z.boolean().optional(),
        supportsDifferentiateWithoutColorAlone: z.boolean().optional(),
        supportsLargerText: z.boolean().optional(),
        supportsReducedMotion: z.boolean().optional(),
        supportsSufficientContrast: z.boolean().optional(),
        supportsVoiceControl: z.boolean().optional(),
        supportsVoiceover: z.boolean().optional(),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const declId = args.declarationId as string | undefined;
        const attrs: Record<string, unknown> = {};
        for (const k of [
          "supportsAudioDescriptions",
          "supportsCaptions",
          "supportsDarkInterface",
          "supportsDifferentiateWithoutColorAlone",
          "supportsLargerText",
          "supportsReducedMotion",
          "supportsSufficientContrast",
          "supportsVoiceControl",
          "supportsVoiceover",
        ] as const) {
          if (args[k] !== undefined) attrs[k] = args[k];
        }

        const method = declId ? "PATCH" : "POST";
        const path = declId
          ? `/v1/accessibilityDeclarations/${declId}`
          : "/v1/accessibilityDeclarations";

        let body: unknown;
        let resourceId: string;
        if (declId) {
          if (args.publish !== undefined) attrs.publish = args.publish;
          body = { data: { type: "accessibilityDeclarations", id: declId, attributes: attrs } };
          resourceId = declId;
        } else {
          const appId = await resolveAppId(args.appId as string | undefined, ctx);
          if (!args.deviceFamily) {
            throw new Error("Creating an accessibility declaration requires 'deviceFamily'.");
          }
          attrs.deviceFamily = args.deviceFamily;
          body = {
            data: {
              type: "accessibilityDeclarations",
              attributes: attrs,
              relationships: { app: { data: { type: "apps", id: appId } } },
            },
          };
          resourceId = appId;
        }

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_update_accessibility_declaration",
          method,
          path,
          resourceId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ method, path, body }),
          execute: async () => {
            const client = ctx.getClient();
            const res = await client.requestJson<JsonApiDocument<JsonApiResource>>({
              method,
              path,
              body,
            });
            return {
              id: res.data.data?.id ?? declId,
              state: res.data.data?.attributes?.state,
              deviceFamily: res.data.data?.attributes?.deviceFamily ?? args.deviceFamily,
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would ${declId ? "update" : "create"} accessibility declaration.`
            : `${declId ? "Updated" : "Created"} accessibility declaration (ID: ${String((result as { id?: string }).id ?? "")}).`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_upsert_nomination",
      toolset: "growth",
      isWrite: true,
      description:
        "Create or update an App Store Featuring Nomination (editorial spotlight pitch). Defaults to draft (submitted=false) unless explicitly submitted.",
      annotations: {
        title: "Create or Update App Store Featuring Nomination",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID (required when creating)."),
        nominationId: z
          .string()
          .optional()
          .describe("Existing Nomination UUID to update (omit to create)."),
        name: z
          .string()
          .min(1)
          .optional()
          .describe("Internal nomination title (required when creating; optional when updating)."),
        type: z
          .enum(["APP_LAUNCH", "APP_ENHANCEMENTS", "NEW_CONTENT"])
          .optional()
          .describe("Nomination type (required when creating; optional when updating)."),
        description: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Editorial pitch describing what makes the release notable (required when creating).",
          ),
        publishStartDate: z
          .string()
          .min(8)
          .optional()
          .describe("Target publish start date in ISO-8601 (required when creating)."),
        publishEndDate: z.string().optional(),
        submitted: z
          .boolean()
          .optional()
          .describe("False for draft (default when creating), true to submit to Apple Editorial."),
        deviceFamilies: z
          .array(z.enum(["IPHONE", "IPAD", "APPLE_TV", "APPLE_WATCH", "MAC", "VISION"]))
          .optional(),
        locales: z.array(z.string().min(2)).optional(),
        notes: z.string().optional(),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const nomId = args.nominationId as string | undefined;
        if (!nomId) {
          const missing: string[] = [];
          if (!args.name) missing.push("name");
          if (!args.type) missing.push("type");
          if (!args.description) missing.push("description");
          if (!args.publishStartDate) missing.push("publishStartDate");
          if (missing.length > 0) {
            throw new Error(`Creating a new featuring nomination requires: ${missing.join(", ")}.`);
          }
        }

        const attrs: Record<string, unknown> = {};
        if (args.name !== undefined) attrs.name = args.name;
        if (args.type !== undefined) attrs.type = args.type;
        if (args.description !== undefined) attrs.description = args.description;
        if (args.publishStartDate !== undefined) attrs.publishStartDate = args.publishStartDate;
        if (args.submitted !== undefined) {
          attrs.submitted = args.submitted === true;
        } else if (!nomId) {
          attrs.submitted = false;
        }
        if (args.publishEndDate !== undefined) attrs.publishEndDate = args.publishEndDate;
        if (args.deviceFamilies !== undefined) attrs.deviceFamilies = args.deviceFamilies;
        if (args.locales !== undefined) attrs.locales = args.locales;
        if (args.notes !== undefined) attrs.notes = args.notes;

        if (Object.keys(attrs).length === 0) {
          throw new Error("No nomination fields specified to update.");
        }

        const method = nomId ? "PATCH" : "POST";
        const path = nomId ? `/v1/nominations/${nomId}` : "/v1/nominations";
        const appId = nomId ? undefined : await resolveAppId(args.appId as string | undefined, ctx);

        const body = nomId
          ? { data: { type: "nominations", id: nomId, attributes: attrs } }
          : {
              data: {
                type: "nominations",
                attributes: attrs,
                relationships: {
                  relatedApps: { data: [{ type: "apps", id: appId }] },
                },
              },
            };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_upsert_nomination",
          method,
          path,
          resourceId: nomId ?? appId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ method, path, body }),
          execute: async () => {
            const client = ctx.getClient();
            const res = await client.requestJson<JsonApiDocument<JsonApiResource>>({
              method,
              path,
              body,
            });
            return {
              id: res.data.data?.id ?? nomId,
              name: res.data.data?.attributes?.name ?? args.name ?? nomId,
              state: res.data.data?.attributes?.state ?? (args.submitted ? "SUBMITTED" : "DRAFT"),
            };
          },
        });

        const nomLabel = String(args.name ?? nomId ?? "nomination");
        return okResult(
          dryRun
            ? `Dry-run: would ${nomId ? "update" : "create"} featuring nomination '${nomLabel}' (submitted=${String(args.submitted === true)}).`
            : `${nomId ? "Updated" : "Created"} featuring nomination '${nomLabel}' (ID: ${String((result as { id?: string }).id ?? "")}).`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_create_analytics_report_request",
      toolset: "growth",
      isWrite: true,
      description:
        "Bootstrap App Store Connect Analytics reporting for an app (POST /v1/analyticsReportRequests) with accessType='ONGOING' (daily/weekly/monthly reports) or 'ONE_TIME_SNAPSHOT'. Pre-checks existing requests to prevent duplicate ONGOING requests.",
      annotations: {
        title: "Create App Store Analytics Report Request",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        accessType: z
          .enum(["ONGOING", "ONE_TIME_SNAPSHOT"])
          .default("ONGOING")
          .describe("Analytics access type (default 'ONGOING')."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const accessType =
          (args.accessType as "ONGOING" | "ONE_TIME_SNAPSHOT" | undefined) ?? "ONGOING";
        const client = ctx.getClient();

        // Check existing requests so ONGOING is cleanly idempotent
        if (accessType === "ONGOING") {
          const existingDoc = await client
            .get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/analyticsReportRequests`, {
              limit: 20,
            })
            .catch(() => null);
          const existingOngoing = (Array.isArray(existingDoc?.data) ? existingDoc.data : []).find(
            (r) =>
              r.attributes?.accessType === "ONGOING" &&
              r.attributes?.stoppedDueToInactivity !== true,
          );
          if (existingOngoing?.id) {
            return okResult(
              `App ${appId} already has an active ONGOING analytics report request (ID: ${existingOngoing.id}).`,
              {
                appId,
                id: existingOngoing.id,
                accessType: "ONGOING",
                alreadyActive: true,
              },
            );
          }
        }

        const body = {
          data: {
            type: "analyticsReportRequests",
            attributes: { accessType },
            relationships: { app: { data: { type: "apps", id: appId } } },
          },
        };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_create_analytics_report_request",
          method: "POST",
          path: "/v1/analyticsReportRequests",
          resourceId: appId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ appId, accessType, body }),
          execute: async () => {
            const doc = await client.post<JsonApiDocument<JsonApiResource>>(
              "/v1/analyticsReportRequests",
              body,
            );
            return {
              id: doc.data?.id,
              appId,
              accessType: doc.data?.attributes?.accessType ?? accessType,
              stoppedDueToInactivity: doc.data?.attributes?.stoppedDueToInactivity ?? false,
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would create ${accessType} analytics report request for app ${appId}.`
            : `Created ${accessType} analytics report request for app ${appId} (ID: ${String((result as { id?: string }).id ?? "")}).`,
          { dryRun, ...result },
        );
      },
    },
  ];
}
