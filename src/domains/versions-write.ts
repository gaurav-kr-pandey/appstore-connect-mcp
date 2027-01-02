// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { AscApiError } from "../client/errors.js";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { expandHome } from "../config.js";
import {
  compareOsVersion,
  type LocaleMetadataInput,
  lintLocaleMetadata,
} from "../policy/linter.js";
import { runGuardedWrite } from "../security/write-gate.js";
import { okResult, type RegisteredToolSpec, resolveAppId } from "../tools/types.js";
import { normalizeLocalPack } from "./audit.js";

const versionLocaleInputSchema = z.object({
  locale: z.string().min(2),
  description: z.string().optional(),
  keywords: z.string().optional(),
  marketingUrl: z.string().optional(),
  promotionalText: z.string().optional(),
  supportUrl: z.string().optional(),
  whatsNew: z.string().optional(),
});

const writeGateSchema = {
  dryRun: z.boolean().optional().describe("Preview planned changes without writing to Apple."),
  confirm: z.boolean().optional().describe("Must be strict JSON boolean true to execute writes."),
  reason: z.string().optional().describe("Human-readable reason recorded in the JSONL audit log."),
};

const VERSION_LOC_FIELDS = [
  "description",
  "keywords",
  "marketingUrl",
  "promotionalText",
  "supportUrl",
  "whatsNew",
] as const;

export function createVersionsWriteTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_create_version",
      toolset: "versions",
      isWrite: true,
      description:
        "Create a new App Store Version in PREPARE_FOR_SUBMISSION (defaults to releaseType='MANUAL' for safe launch control).",
      annotations: {
        title: "Create New App Store Version",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        platform: z
          .enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"])
          .describe("Target Apple platform."),
        versionString: z.string().min(1).describe("Semantic marketing version (e.g. '1.0.3')."),
        releaseType: z
          .enum(["MANUAL", "AFTER_APPROVAL", "SCHEDULED"])
          .default("MANUAL")
          .describe("Release behavior after approval (default 'MANUAL')."),
        copyright: z.string().optional().describe("Optional copyright line."),
        earliestReleaseDate: z
          .string()
          .optional()
          .describe("ISO-8601 date required only when releaseType='SCHEDULED'."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const attributes: Record<string, unknown> = {
          platform: args.platform,
          versionString: args.versionString,
          releaseType: args.releaseType ?? "MANUAL",
        };
        if (args.copyright !== undefined) attributes.copyright = args.copyright;
        if (args.earliestReleaseDate !== undefined) {
          attributes.earliestReleaseDate = args.earliestReleaseDate;
        }
        const body = {
          data: {
            type: "appStoreVersions",
            attributes,
            relationships: { app: { data: { type: "apps", id: appId } } },
          },
        };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_create_version",
          method: "POST",
          path: "/v1/appStoreVersions",
          resourceId: appId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ appId, body }),
          execute: async () => {
            const client = ctx.getClient();
            const doc = await client.post<JsonApiDocument<JsonApiResource>>(
              "/v1/appStoreVersions",
              body,
            );
            return {
              id: doc.data?.id,
              versionString: doc.data?.attributes?.versionString,
              platform: doc.data?.attributes?.platform,
              releaseType: doc.data?.attributes?.releaseType,
              state: doc.data?.attributes?.appVersionState ?? doc.data?.attributes?.appStoreState,
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would create ${String(args.platform)} version ${String(args.versionString)} (releaseType=${String(attributes.releaseType)}).`
            : `Created ${String(args.platform)} version ${String(args.versionString)} (ID: ${String((result as { id?: string }).id ?? "")}).`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_attach_build",
      toolset: "versions",
      isWrite: true,
      description:
        "Attach a verified VALID build to an App Store Version (or detach when buildId=null). Pre-checks build processingState and policy minOsVersionFloor to prevent silent OS-compatibility regressions.",
      annotations: {
        title: "Attach or Swap Build on App Store Version",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        versionId: z.string().min(1).describe("App Store Version UUID."),
        buildId: z
          .string()
          .nullable()
          .describe("Target Build UUID to attach, or null to detach the current build."),
        allowMinOsExceedsFloor: z
          .boolean()
          .optional()
          .describe(
            "Set true to override policy minOsVersionFloor check if intentionally raising minimum OS.",
          ),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const versionId = String(args.versionId);
        const buildId = args.buildId as string | null;
        const client = ctx.getClient();
        let buildSummary: Record<string, unknown> | null = null;

        if (buildId !== null) {
          const bDoc = await client.get<JsonApiDocument<JsonApiResource>>(`/v1/builds/${buildId}`, {
            include: "buildBundles",
          });
          const build = bDoc.data;
          if (!build) throw new Error(`Build '${buildId}' not found.`);
          const state = String(build.attributes?.processingState ?? "UNKNOWN");
          if (state !== "VALID") {
            throw new Error(
              `Build '${buildId}' is in state '${state}' (must be 'VALID' before attaching). Use asc_wait_for_build first.`,
            );
          }
          if (build.attributes?.expired === true) {
            throw new Error(`Build '${buildId}' is expired and cannot be attached.`);
          }
          const bb = (bDoc.included ?? []).find((i) => i.type === "buildBundles");
          const minOs =
            (build.attributes?.minOsVersion as string | undefined) ??
            (bb?.attributes?.minimumOsVersion as string | undefined) ??
            null;
          if (
            ctx.policy.minOsVersionFloor &&
            minOs &&
            compareOsVersion(minOs, ctx.policy.minOsVersionFloor) > 0 &&
            args.allowMinOsExceedsFloor !== true
          ) {
            throw new Error(
              `Build '${buildId}' requires OS ${minOs}, exceeding policy minOsVersionFloor ${ctx.policy.minOsVersionFloor}. Fix deployment target or pass allowMinOsExceedsFloor=true.`,
            );
          }
          buildSummary = {
            id: build.id,
            buildNumber: build.attributes?.version,
            processingState: state,
            minOsVersion: minOs,
            usesNonExemptEncryption: build.attributes?.usesNonExemptEncryption,
          };
        }

        const path = `/v1/appStoreVersions/${versionId}/relationships/build`;
        const body = { data: buildId === null ? null : { type: "builds", id: buildId } };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_attach_build",
          method: "PATCH",
          path,
          resourceId: versionId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ versionId, buildId, buildSummary, body }),
          execute: async () => {
            await client.patch(path, body);
            return { versionId, buildId, buildSummary, attached: buildId !== null };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would ${buildId === null ? "detach build from" : `attach build '${buildId}' to`} version '${versionId}'.`
            : `${buildId === null ? "Detached build from" : `Attached build '${buildId}' to`} version '${versionId}'.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_sync_version_localizations",
      toolset: "versions",
      isWrite: true,
      description:
        "Batch upsert 1..N App Store Version Localizations from inline JSON or a local locale-pack file. Runs the Apple Review Policy & ASO Linter first, computes exact diffs in dryRun, omits undefined fields on PATCH, streams progress, and isolates per-locale 409 locks.",
      annotations: {
        title: "Sync Multi-Locale Version Metadata (Policy-Guarded)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        versionId: z.string().min(1).describe("Target App Store Version UUID."),
        locales: z
          .array(versionLocaleInputSchema)
          .optional()
          .describe("Inline array of locale updates."),
        filePath: z
          .string()
          .optional()
          .describe("Alternative path to a local metadata JSON pack file."),
        ...writeGateSchema,
      },
      async handler(args, ctx, progress) {
        const versionId = String(args.versionId);
        let items: LocaleMetadataInput[];
        if (args.filePath) {
          const p = expandHome(String(args.filePath));
          if (!existsSync(p)) throw new Error(`Metadata file not found: ${p}`);
          items = normalizeLocalPack(JSON.parse(readFileSync(p, "utf8")));
        } else if (Array.isArray(args.locales) && args.locales.length > 0) {
          items = args.locales as LocaleMetadataInput[];
        } else {
          throw new Error("Provide either non-empty 'locales' or 'filePath'.");
        }

        // Pre-flight policy gate (Guideline 5.2.5 / 5.2.1 / 2.3.7 / char limits)
        const lint = lintLocaleMetadata(items, ctx.policy);
        if (!lint.passed) {
          throw new Error(
            `Policy lint blocked asc_sync_version_localizations (${lint.errorCount} error(s)): ${lint.findings
              .filter((f) => f.severity === "error")
              .map((f) => `[${f.guideline}] ${f.locale}.${f.field}: ${f.message}`)
              .join("; ")}`,
          );
        }

        const client = ctx.getClient();
        const liveDoc = await client.get<JsonApiDocument<JsonApiResource[]>>(
          `/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations`,
          { limit: 100 },
        );
        const liveByLocale = new Map<string, JsonApiResource>();
        for (const r of Array.isArray(liveDoc.data) ? liveDoc.data : []) {
          if (typeof r.attributes?.locale === "string") {
            liveByLocale.set(r.attributes.locale, r);
          }
        }

        interface PlannedLocaleOp {
          locale: string;
          action: "create" | "update" | "unchanged";
          existingId?: string;
          attributes: Record<string, unknown>;
          changedFields: string[];
        }

        const plan: PlannedLocaleOp[] = [];
        for (const item of items) {
          const existing = liveByLocale.get(item.locale);
          const attributes: Record<string, unknown> = {};
          const changedFields: string[] = [];

          for (const field of VERSION_LOC_FIELDS) {
            const nextVal = item[field];
            if (nextVal === undefined) continue;
            const liveVal = existing?.attributes?.[field];
            if (!existing || (liveVal ?? "") !== (nextVal ?? "")) {
              attributes[field] = nextVal;
              changedFields.push(field);
            }
          }

          if (!existing) {
            plan.push({ locale: item.locale, action: "create", attributes, changedFields });
          } else if (changedFields.length > 0) {
            plan.push({
              locale: item.locale,
              action: "update",
              existingId: existing.id,
              attributes,
              changedFields,
            });
          } else {
            plan.push({
              locale: item.locale,
              action: "unchanged",
              existingId: existing.id,
              attributes: {},
              changedFields: [],
            });
          }
        }

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_sync_version_localizations",
          method: "PATCH",
          path: `/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations`,
          resourceId: versionId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({
            versionId,
            policyWarnings: lint.warningCount,
            plan: plan.map((p) => ({
              locale: p.locale,
              action: p.action,
              changedFields: p.changedFields,
            })),
          }),
          execute: async () => {
            const created: string[] = [];
            const updated: string[] = [];
            const unchanged: string[] = [];
            const lockedOrFailed: Array<{ locale: string; error: string }> = [];

            const actionable = plan.filter((p) => p.action !== "unchanged");
            let doneCount = 0;

            for (const op of plan) {
              if (op.action === "unchanged") {
                unchanged.push(op.locale);
                continue;
              }
              try {
                if (op.action === "create") {
                  await client.post("/v1/appStoreVersionLocalizations", {
                    data: {
                      type: "appStoreVersionLocalizations",
                      attributes: { locale: op.locale, ...op.attributes },
                      relationships: {
                        appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
                      },
                    },
                  });
                  created.push(op.locale);
                } else if (op.existingId) {
                  await client.patch(`/v1/appStoreVersionLocalizations/${op.existingId}`, {
                    data: {
                      type: "appStoreVersionLocalizations",
                      id: op.existingId,
                      attributes: op.attributes,
                    },
                  });
                  updated.push(op.locale);
                }
              } catch (err) {
                lockedOrFailed.push({
                  locale: op.locale,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
              doneCount += 1;
              await progress.report(
                doneCount,
                actionable.length,
                `Synced ${op.locale} (${doneCount}/${actionable.length})`,
              );
            }

            return {
              versionId,
              policyWarnings: lint.warningCount,
              created,
              updated,
              unchanged,
              lockedOrFailed,
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run diff for version '${versionId}': ${plan.filter((p) => p.action === "create").length} create, ${plan.filter((p) => p.action === "update").length} update, ${plan.filter((p) => p.action === "unchanged").length} unchanged (policy lint passed).`
            : `Synced localizations for version '${versionId}': ${(result as { created: string[] }).created.length} created, ${(result as { updated: string[] }).updated.length} updated, ${(result as { unchanged: string[] }).unchanged.length} unchanged, ${(result as { lockedOrFailed: unknown[] }).lockedOrFailed.length} locked/failed.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_update_review_details",
      toolset: "versions",
      isWrite: true,
      description:
        "Create or update App Store Review Details (contact info, review notes, demoAccountRequired). Supports clearDemoCredentials=true to wipe hidden stale demo usernames/passwords; never echoes demoAccountPassword.",
      annotations: {
        title: "Update App Review Details & Wipe Stale Demo Credentials",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        versionId: z.string().min(1).describe("App Store Version UUID."),
        contactFirstName: z.string().optional(),
        contactLastName: z.string().optional(),
        contactPhone: z.string().optional(),
        contactEmail: z.string().optional(),
        notes: z
          .string()
          .optional()
          .describe("Reviewer notes (pricing/trial instructions, hardware guidance)."),
        demoAccountRequired: z.boolean().optional(),
        demoAccountName: z.string().nullable().optional(),
        demoAccountPassword: z.string().nullable().optional(),
        clearDemoCredentials: z
          .boolean()
          .optional()
          .describe(
            "Set true to set demoAccountRequired=false and null out stored demoAccountName/demoAccountPassword.",
          ),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const versionId = String(args.versionId);
        const client = ctx.getClient();

        let existingId: string | undefined;
        try {
          const existing = await client.get<JsonApiDocument<JsonApiResource | null>>(
            `/v1/appStoreVersions/${versionId}/appStoreReviewDetail`,
          );
          existingId = existing.data?.id;
        } catch (err) {
          // Only treat HTTP 404 as "no review detail exists yet -> create via POST"
          if (!(err instanceof AscApiError && err.status === 404)) {
            throw err;
          }
        }

        const attributes: Record<string, unknown> = {};
        for (const k of [
          "contactFirstName",
          "contactLastName",
          "contactPhone",
          "contactEmail",
          "notes",
          "demoAccountRequired",
          "demoAccountName",
          "demoAccountPassword",
        ] as const) {
          if (args[k] !== undefined) attributes[k] = args[k];
        }
        if (args.clearDemoCredentials === true) {
          attributes.demoAccountRequired = false;
          attributes.demoAccountName = null;
          attributes.demoAccountPassword = null;
        }

        if (Object.keys(attributes).length === 0) {
          throw new Error("No App Review Detail fields specified.");
        }

        const method = existingId ? "PATCH" : "POST";
        const path = existingId
          ? `/v1/appStoreReviewDetails/${existingId}`
          : "/v1/appStoreReviewDetails";
        const body = existingId
          ? { data: { type: "appStoreReviewDetails", id: existingId, attributes } }
          : {
              data: {
                type: "appStoreReviewDetails",
                attributes,
                relationships: {
                  appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
                },
              },
            };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_update_review_details",
          method,
          path,
          resourceId: existingId ?? versionId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ versionId, existingId: existingId ?? null, method, path, attributes }),
          execute: async () => {
            const res = await client.requestJson<JsonApiDocument<JsonApiResource>>({
              method,
              path,
              body,
            });
            return {
              id: res.data.data?.id ?? existingId,
              versionId,
              demoAccountRequired: res.data.data?.attributes?.demoAccountRequired,
              clearedDemoCredentials: args.clearDemoCredentials === true,
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would ${method} App Review Details for version '${versionId}'.`
            : `Updated App Review Details for version '${versionId}'.`,
          { dryRun, ...result },
        );
      },
    },
  ];
}
