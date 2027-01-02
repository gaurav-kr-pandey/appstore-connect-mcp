// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { basename, extname } from "node:path";
import { z } from "zod";
import { AscApiError } from "../client/errors.js";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { expandHome } from "../config.js";
import { runGuardedWrite } from "../security/write-gate.js";
import { okResult, type RegisteredToolSpec, resolveAppId } from "../tools/types.js";
import {
  type AppleUploadOperation,
  executeUploadOperations,
  pollAssetDeliveryState,
} from "../upload/chunked-uploader.js";
import { computeFileChecksums } from "../upload/media-inspector.js";

const writeGateSchema = {
  dryRun: z.boolean().optional().describe("Preview planned changes without writing to Apple."),
  confirm: z.boolean().optional().describe("Must be strict JSON boolean true to execute writes."),
  reason: z.string().optional().describe("Human-readable reason recorded in the JSONL audit log."),
};

function inferBuildUti(filePath: string): "com.apple.ipa" | "com.apple.pkg" {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".ipa") return "com.apple.ipa";
  if (ext === ".pkg") return "com.apple.pkg";
  throw new Error(
    `Unsupported build archive extension '${ext}'. Apple API 4.1 expects a signed '.ipa' (iOS/visionOS/tvOS) or '.pkg' (macOS).`,
  );
}

export function createTestFlightWriteTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_upload_build",
      toolset: "testflight",
      isWrite: true,
      description:
        "Upload a signed .ipa or .pkg build natively via Apple ASC API 4.1 (/v1/buildUploads + /v1/buildUploadFiles) with duplicate (version, build) pre-check, streaming MD5+SHA-256 checksums, chunked PUT, and MCP progress notifications (no altool required).",
      annotations: {
        title: "Upload Build via Native Apple REST API 4.1",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        filePath: z.string().min(1).describe("Local path to signed .ipa or .pkg archive."),
        platform: z.enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"]).describe("Target platform."),
        version: z.string().min(1).describe("CFBundleShortVersionString (e.g. '1.0.3')."),
        buildNumber: z.string().min(1).describe("CFBundleVersion (e.g. '1000.0.33')."),
        waitForCommit: z
          .boolean()
          .default(true)
          .describe(
            "Poll buildUploadFile delivery state until COMPLETE after commit (default true).",
          ),
        ...writeGateSchema,
      },
      async handler(args, ctx, progress) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const filePath = expandHome(String(args.filePath));
        const uti = inferBuildUti(filePath);
        const fileName = basename(filePath);
        const version = String(args.version);
        const buildNumber = String(args.buildNumber);
        const platform = String(args.platform);

        const checksums = await computeFileChecksums(filePath);
        const client = ctx.getClient();

        // Duplicate (platform, version, buildNumber) pre-check
        const dupDoc = await client.get<JsonApiDocument<JsonApiResource[]>>("/v1/builds", {
          "filter[app]": appId,
          "filter[preReleaseVersion.platform]": platform,
          "filter[preReleaseVersion.version]": version,
          "filter[version]": buildNumber,
          limit: 1,
        });
        if (Array.isArray(dupDoc.data) && dupDoc.data.length > 0) {
          throw new Error(
            `Duplicate build detected: ${platform} version '${version}' build '${buildNumber}' already exists in App Store Connect (ID: ${dupDoc.data[0]?.id}). Increment CFBundleVersion before uploading.`,
          );
        }

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_upload_build",
          method: "POST",
          path: "/v1/buildUploads",
          resourceId: appId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({
            appId,
            platform,
            version,
            buildNumber,
            fileName,
            uti,
            ...checksums,
            duplicateFound: false,
          }),
          execute: async () => {
            // Step 1: Reserve buildUpload
            const uploadDoc = await client.post<JsonApiDocument<JsonApiResource>>(
              "/v1/buildUploads",
              {
                data: {
                  type: "buildUploads",
                  attributes: {
                    cfBundleShortVersionString: version,
                    cfBundleVersion: buildNumber,
                    platform,
                  },
                  relationships: { app: { data: { type: "apps", id: appId } } },
                },
              },
            );
            const buildUploadId = uploadDoc.data?.id;
            if (!buildUploadId) throw new Error("Apple did not return buildUpload ID.");

            // Step 2: Reserve buildUploadFile & receive presigned uploadOperations
            const fileDoc = await client.post<JsonApiDocument<JsonApiResource>>(
              "/v1/buildUploadFiles",
              {
                data: {
                  type: "buildUploadFiles",
                  attributes: {
                    assetType: "ASSET",
                    fileName,
                    fileSize: checksums.fileSize,
                    uti,
                  },
                  relationships: {
                    buildUpload: { data: { type: "buildUploads", id: buildUploadId } },
                  },
                },
              },
            );
            const fileId = fileDoc.data?.id;
            if (!fileId) throw new Error("Apple did not return buildUploadFile ID.");
            const uploadOps = (fileDoc.data?.attributes?.uploadOperations ??
              []) as AppleUploadOperation[];

            // Step 3: Stream chunks to presigned URLs
            const uploadStats = await executeUploadOperations({
              client,
              filePath,
              uploadOperations: uploadOps,
              progress,
              label: `${fileName}`,
            });

            // Step 4: Commit with dual SHA_256 + MD5 sourceFileChecksums
            await client.patch(`/v1/buildUploadFiles/${fileId}`, {
              data: {
                type: "buildUploadFiles",
                id: fileId,
                attributes: {
                  uploaded: true,
                  sourceFileChecksums: {
                    file: { hash: checksums.sha256, algorithm: "SHA_256" },
                    composite: { hash: checksums.md5, algorithm: "MD5" },
                  },
                },
              },
            });

            // Step 5: Optional poll until file ingestion completes
            let deliveryState = "COMMITTED";
            if (args.waitForCommit !== false) {
              const polled = await pollAssetDeliveryState({
                client,
                getPath: `/v1/buildUploadFiles/${fileId}`,
                timeoutSeconds: 180,
                intervalSeconds: 3,
                progress,
                label: fileName,
              });
              deliveryState = polled.state;
            }

            return {
              appId,
              buildUploadId,
              buildUploadFileId: fileId,
              fileName,
              ...checksums,
              ...uploadStats,
              deliveryState,
              nextStep: `Call asc_wait_for_build(version='${version}', buildNumber='${buildNumber}') to wait for Apple build processing.`,
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run validated build upload '${fileName}' (${checksums.fileSize} bytes, SHA-256 verified, no duplicate build).`
            : `Uploaded build '${fileName}' (${version} / ${buildNumber}) via API 4.1 (${String((result as { deliveryState?: string }).deliveryState)}).`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_update_testflight_metadata",
      toolset: "testflight",
      isWrite: true,
      description:
        "Update TestFlight Beta App Localizations (description, feedbackEmail, marketingUrl, privacyPolicyUrl), Beta App Review Details (with clearDemoCredentials), and/or per-build 'What to Test' notes.",
      annotations: {
        title: "Update TestFlight Metadata & What to Test",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        betaAppLocalization: z
          .object({
            locale: z.string().min(2),
            description: z.string().optional(),
            feedbackEmail: z.string().optional(),
            marketingUrl: z.string().optional(),
            privacyPolicyUrl: z.string().optional(),
          })
          .optional(),
        betaReviewDetail: z
          .object({
            contactFirstName: z.string().optional(),
            contactLastName: z.string().optional(),
            contactPhone: z.string().optional(),
            contactEmail: z.string().optional(),
            notes: z.string().optional(),
            demoAccountRequired: z.boolean().optional(),
            demoAccountName: z.string().nullable().optional(),
            demoAccountPassword: z.string().nullable().optional(),
            clearDemoCredentials: z.boolean().optional(),
          })
          .optional(),
        betaBuildNotes: z
          .object({
            buildId: z.string().min(1),
            locale: z.string().min(2),
            whatsNew: z.string().min(1),
          })
          .optional(),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const client = ctx.getClient();
        const planned: Array<{
          op: string;
          method: "POST" | "PATCH";
          path: string;
          body: unknown;
        }> = [];

        const bal = args.betaAppLocalization as
          | {
              locale: string;
              description?: string;
              feedbackEmail?: string;
              marketingUrl?: string;
              privacyPolicyUrl?: string;
            }
          | undefined;
        if (bal) {
          const existing = await client.get<JsonApiDocument<JsonApiResource[]>>(
            `/v1/apps/${appId}/betaAppLocalizations`,
            { limit: 50 },
          );
          const match = (Array.isArray(existing.data) ? existing.data : []).find(
            (l) => l.attributes?.locale === bal.locale,
          );
          const attrs: Record<string, unknown> = {};
          if (bal.description !== undefined) attrs.description = bal.description;
          if (bal.feedbackEmail !== undefined) attrs.feedbackEmail = bal.feedbackEmail;
          if (bal.marketingUrl !== undefined) attrs.marketingUrl = bal.marketingUrl;
          if (bal.privacyPolicyUrl !== undefined) attrs.privacyPolicyUrl = bal.privacyPolicyUrl;

          if (match) {
            planned.push({
              op: `update_beta_app_localization:${bal.locale}`,
              method: "PATCH",
              path: `/v1/betaAppLocalizations/${match.id}`,
              body: { data: { type: "betaAppLocalizations", id: match.id, attributes: attrs } },
            });
          } else {
            planned.push({
              op: `create_beta_app_localization:${bal.locale}`,
              method: "POST",
              path: "/v1/betaAppLocalizations",
              body: {
                data: {
                  type: "betaAppLocalizations",
                  attributes: { locale: bal.locale, ...attrs },
                  relationships: { app: { data: { type: "apps", id: appId } } },
                },
              },
            });
          }
        }

        const brd = args.betaReviewDetail as Record<string, unknown> | undefined;
        if (brd) {
          const reviewDoc = await client.get<JsonApiDocument<JsonApiResource>>(
            `/v1/apps/${appId}/betaAppReviewDetail`,
          );
          const reviewId = reviewDoc.data?.id;
          if (!reviewId) throw new Error(`No Beta App Review Detail found for app '${appId}'.`);
          const attrs: Record<string, unknown> = {};
          for (const k of [
            "contactFirstName",
            "contactLastName",
            "contactPhone",
            "contactEmail",
            "notes",
            "demoAccountRequired",
            "demoAccountName",
            "demoAccountPassword",
          ]) {
            if (brd[k] !== undefined) attrs[k] = brd[k];
          }
          if (brd.clearDemoCredentials === true) {
            attrs.demoAccountRequired = false;
            attrs.demoAccountName = null;
            attrs.demoAccountPassword = null;
          }
          planned.push({
            op: "update_beta_review_detail",
            method: "PATCH",
            path: `/v1/betaAppReviewDetails/${reviewId}`,
            body: { data: { type: "betaAppReviewDetails", id: reviewId, attributes: attrs } },
          });
        }

        const bbn = args.betaBuildNotes as
          | { buildId: string; locale: string; whatsNew: string }
          | undefined;
        if (bbn) {
          const buildLocs = await client.get<JsonApiDocument<JsonApiResource[]>>(
            `/v1/builds/${bbn.buildId}/betaBuildLocalizations`,
            { limit: 50 },
          );
          const match = (Array.isArray(buildLocs.data) ? buildLocs.data : []).find(
            (l) => l.attributes?.locale === bbn.locale,
          );
          if (match) {
            planned.push({
              op: `update_beta_build_notes:${bbn.locale}`,
              method: "PATCH",
              path: `/v1/betaBuildLocalizations/${match.id}`,
              body: {
                data: {
                  type: "betaBuildLocalizations",
                  id: match.id,
                  attributes: { whatsNew: bbn.whatsNew },
                },
              },
            });
          } else {
            planned.push({
              op: `create_beta_build_notes:${bbn.locale}`,
              method: "POST",
              path: "/v1/betaBuildLocalizations",
              body: {
                data: {
                  type: "betaBuildLocalizations",
                  attributes: { locale: bbn.locale, whatsNew: bbn.whatsNew },
                  relationships: { build: { data: { type: "builds", id: bbn.buildId } } },
                },
              },
            });
          }
        }

        if (planned.length === 0) {
          throw new Error(
            "Provide at least one of 'betaAppLocalization', 'betaReviewDetail', or 'betaBuildNotes'.",
          );
        }

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_update_testflight_metadata",
          method: "PATCH",
          path: `/v1/apps/${appId}/betaAppLocalizations`,
          resourceId: appId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ appId, operations: planned }),
          execute: async () => {
            const applied: Array<{ op: string; status: number }> = [];
            for (const op of planned) {
              const res = await client.requestJson({
                method: op.method,
                path: op.path,
                body: op.body,
              });
              applied.push({ op: op.op, status: res.status });
            }
            return { appId, applied };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run planned ${planned.length} TestFlight metadata update(s) for app ${appId}.`
            : `Applied ${planned.length} TestFlight metadata update(s) for app ${appId}.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_upsert_beta_group",
      toolset: "testflight",
      isWrite: true,
      description:
        "Create a new TestFlight Beta Group or update an existing Beta Group (name, publicLinkEnabled, publicLinkLimit, feedbackEnabled).",
      annotations: {
        title: "Create or Update TestFlight Beta Group",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID (required when creating)."),
        groupId: z
          .string()
          .optional()
          .describe("Existing Beta Group UUID to update (omit to create)."),
        name: z
          .string()
          .min(1)
          .optional()
          .describe("Beta group display name (required when creating; optional when updating)."),
        isInternalGroup: z.boolean().optional().describe("Only settable at creation time."),
        hasAccessToAllBuilds: z
          .boolean()
          .optional()
          .describe("Internal groups only; settable at creation."),
        publicLinkEnabled: z.boolean().optional(),
        publicLinkLimitEnabled: z.boolean().optional(),
        publicLinkLimit: z.number().int().min(1).max(10000).optional(),
        feedbackEnabled: z.boolean().optional(),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const groupId = args.groupId as string | undefined;
        const groupName = (args.name as string | undefined)?.trim();
        if (!groupId && !groupName) {
          throw new Error("Creating a new Beta Group requires 'name'.");
        }
        const attrs: Record<string, unknown> = {};
        if (groupName !== undefined && groupName !== "") attrs.name = groupName;
        for (const k of [
          "publicLinkEnabled",
          "publicLinkLimitEnabled",
          "publicLinkLimit",
          "feedbackEnabled",
        ] as const) {
          if (args[k] !== undefined) attrs[k] = args[k];
        }
        if (!groupId) {
          if (args.isInternalGroup !== undefined) attrs.isInternalGroup = args.isInternalGroup;
          if (args.hasAccessToAllBuilds !== undefined) {
            attrs.hasAccessToAllBuilds = args.hasAccessToAllBuilds;
          }
        }
        if (Object.keys(attrs).length === 0) {
          throw new Error("No Beta Group fields specified to update.");
        }

        const method = groupId ? "PATCH" : "POST";
        const path = groupId ? `/v1/betaGroups/${groupId}` : "/v1/betaGroups";
        const appId = groupId
          ? undefined
          : await resolveAppId(args.appId as string | undefined, ctx);
        const body = groupId
          ? { data: { type: "betaGroups", id: groupId, attributes: attrs } }
          : {
              data: {
                type: "betaGroups",
                attributes: attrs,
                relationships: { app: { data: { type: "apps", id: appId } } },
              },
            };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_upsert_beta_group",
          method,
          path,
          resourceId: groupId ?? appId,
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
              id: res.data.data?.id ?? groupId,
              name: res.data.data?.attributes?.name ?? groupName ?? groupId,
              publicLink: res.data.data?.attributes?.publicLink ?? null,
            };
          },
        });

        const label = groupName ?? groupId ?? "beta-group";
        return okResult(
          dryRun
            ? `Dry-run: would ${groupId ? "update" : "create"} Beta Group '${label}'.`
            : `${groupId ? "Updated" : "Created"} Beta Group '${label}' (ID: ${String((result as { id?: string }).id ?? "")}).`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_add_beta_tester",
      toolset: "testflight",
      isWrite: true,
      description:
        "Add a TestFlight beta tester and assign them to one or more Beta Groups. Gracefully handles 409 when the tester already exists on your team by looking up their ID and linking them to the group(s).",
      annotations: {
        title: "Add TestFlight Beta Tester to Group(s)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        email: z.string().email().describe("Tester email address."),
        firstName: z.string().optional(),
        lastName: z.string().optional(),
        betaGroupIds: z.array(z.string().min(1)).min(1).describe("Target Beta Group UUID(s)."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const email = String(args.email).trim();
        const groupIds = args.betaGroupIds as string[];
        const body = {
          data: {
            type: "betaTesters",
            attributes: {
              email,
              ...(args.firstName ? { firstName: args.firstName } : {}),
              ...(args.lastName ? { lastName: args.lastName } : {}),
            },
            relationships: {
              betaGroups: {
                data: groupIds.map((id) => ({ type: "betaGroups", id })),
              },
            },
          },
        };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_add_beta_tester",
          method: "POST",
          path: "/v1/betaTesters",
          resourceId: groupIds[0],
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ email, betaGroupIds: groupIds, body }),
          execute: async () => {
            const client = ctx.getClient();
            try {
              const doc = await client.post<JsonApiDocument<JsonApiResource>>(
                "/v1/betaTesters",
                body,
              );
              return { testerId: doc.data?.id, email, betaGroupIds: groupIds, mode: "created" };
            } catch (err) {
              if (err instanceof AscApiError && err.status === 409) {
                const lookup = await client.get<JsonApiDocument<JsonApiResource[]>>(
                  "/v1/betaTesters",
                  { "filter[email]": email, limit: 5 },
                );
                const existingId = Array.isArray(lookup.data) ? lookup.data[0]?.id : undefined;
                if (!existingId) throw err;
                for (const gid of groupIds) {
                  await client.post(`/v1/betaGroups/${gid}/relationships/betaTesters`, {
                    data: [{ type: "betaTesters", id: existingId }],
                  });
                }
                return {
                  testerId: existingId,
                  email,
                  betaGroupIds: groupIds,
                  mode: "linked_existing_tester",
                };
              }
              throw err;
            }
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would add beta tester '${email}' to ${groupIds.length} group(s).`
            : `Added beta tester '${email}' to ${groupIds.length} group(s) (${String((result as { mode?: string }).mode)}).`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_remove_beta_tester",
      toolset: "testflight",
      isWrite: true,
      description:
        "Remove a TestFlight beta tester from specified Beta Group(s), or delete the beta tester record entirely when betaGroupIds is omitted.",
      annotations: {
        title: "Remove TestFlight Beta Tester",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        testerId: z.string().min(1).describe("Beta Tester UUID."),
        betaGroupIds: z
          .array(z.string().min(1))
          .optional()
          .describe(
            "If provided, unlinks tester only from these groups; if omitted, deletes the tester completely.",
          ),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const testerId = String(args.testerId);
        const groupIds = args.betaGroupIds as string[] | undefined;
        const removeFromGroupsOnly = Array.isArray(groupIds) && groupIds.length > 0;

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_remove_beta_tester",
          method: "DELETE",
          path: removeFromGroupsOnly
            ? `/v1/betaGroups/${groupIds[0]}/relationships/betaTesters`
            : `/v1/betaTesters/${testerId}`,
          resourceId: testerId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({
            testerId,
            scope: removeFromGroupsOnly ? "unlink_from_groups" : "delete_tester",
            betaGroupIds: groupIds ?? [],
          }),
          execute: async () => {
            const client = ctx.getClient();
            if (removeFromGroupsOnly) {
              for (const gid of groupIds) {
                await client.delete(`/v1/betaGroups/${gid}/relationships/betaTesters`, {
                  data: [{ type: "betaTesters", id: testerId }],
                });
              }
              return { testerId, unlinkedGroups: groupIds };
            }
            await client.delete(`/v1/betaTesters/${testerId}`);
            return { testerId, deleted: true };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would ${removeFromGroupsOnly ? `unlink tester '${testerId}' from ${groupIds.length} group(s)` : `delete beta tester '${testerId}'`}.`
            : `${removeFromGroupsOnly ? `Unlinked tester '${testerId}' from ${groupIds.length} group(s)` : `Deleted beta tester '${testerId}'`}.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_assign_build_to_beta_group",
      toolset: "testflight",
      isWrite: true,
      description:
        "Assign a VALID build to one or more TestFlight Beta Groups, and optionally submit the build for External Beta App Review.",
      annotations: {
        title: "Assign Build to TestFlight Beta Group(s)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        buildId: z.string().min(1).describe("Build UUID."),
        betaGroupIds: z.array(z.string().min(1)).min(1).describe("Beta Group UUID(s) to assign."),
        submitForBetaReview: z
          .boolean()
          .optional()
          .describe("Set true to also submit the build for External TestFlight Beta App Review."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const buildId = String(args.buildId);
        const groupIds = args.betaGroupIds as string[];
        const submitBeta = args.submitForBetaReview === true;

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_assign_build_to_beta_group",
          method: "POST",
          path: `/v1/betaGroups/${groupIds[0]}/relationships/builds`,
          resourceId: buildId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ buildId, betaGroupIds: groupIds, submitForBetaReview: submitBeta }),
          execute: async () => {
            const client = ctx.getClient();
            for (const gid of groupIds) {
              await client.post(`/v1/betaGroups/${gid}/relationships/builds`, {
                data: [{ type: "builds", id: buildId }],
              });
            }
            let betaSubmissionId: string | null = null;
            if (submitBeta) {
              const subDoc = await client.post<JsonApiDocument<JsonApiResource>>(
                "/v1/betaAppReviewSubmissions",
                {
                  data: {
                    type: "betaAppReviewSubmissions",
                    relationships: { build: { data: { type: "builds", id: buildId } } },
                  },
                },
              );
              betaSubmissionId = subDoc.data?.id ?? null;
            }
            return { buildId, assignedGroups: groupIds, betaSubmissionId };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would assign build '${buildId}' to ${groupIds.length} beta group(s)${submitBeta ? " and submit for Beta Review" : ""}.`
            : `Assigned build '${buildId}' to ${groupIds.length} beta group(s)${submitBeta ? " and submitted for Beta Review" : ""}.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_expire_build",
      toolset: "testflight",
      isWrite: true,
      description:
        "Expire an old TestFlight build (PATCH /v1/builds/{id} expired=true). Pre-checks whether the build is currently attached to a Distribution App Store version and warns clearly.",
      annotations: {
        title: "Expire TestFlight Build",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        buildId: z.string().min(1).describe("Build UUID to expire."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const buildId = String(args.buildId);
        const client = ctx.getClient();
        const bDoc = await client.get<JsonApiDocument<JsonApiResource>>(`/v1/builds/${buildId}`, {
          include: "appStoreVersion",
        });
        const attachedVersion = (bDoc.included ?? []).find((i) => i.type === "appStoreVersions");
        const warning = attachedVersion
          ? `Warning: build '${buildId}' is referenced by App Store version ${String(attachedVersion.attributes?.versionString)} (${String(attachedVersion.attributes?.appVersionState ?? attachedVersion.attributes?.appStoreState)}). Expiring affects TestFlight availability.`
          : null;

        const path = `/v1/builds/${buildId}`;
        const body = { data: { type: "builds", id: buildId, attributes: { expired: true } } };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_expire_build",
          method: "PATCH",
          path,
          resourceId: buildId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ buildId, warning, body }),
          execute: async () => {
            await client.patch(path, body);
            return { buildId, expired: true, warning };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would expire build '${buildId}'.${warning ? ` ${warning}` : ""}`
            : `Expired build '${buildId}'.${warning ? ` ${warning}` : ""}`,
          { dryRun, ...result },
        );
      },
    },
  ];
}
