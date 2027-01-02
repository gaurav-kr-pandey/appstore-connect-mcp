// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import {
  compareOsVersion,
  type LocaleMetadataInput,
  lintLocaleMetadata,
} from "../policy/linter.js";
import { requireExplicitAck, runGuardedWrite } from "../security/write-gate.js";
import {
  okResult,
  type RegisteredToolSpec,
  resolveAppId,
  resolveTargetAppInfo,
} from "../tools/types.js";

const writeGateSchema = {
  dryRun: z
    .boolean()
    .optional()
    .describe("Run all pre-flight checks and preview steps without writing."),
  confirm: z.boolean().optional().describe("Must be strict JSON boolean true to execute writes."),
  reason: z.string().optional().describe("Human-readable reason recorded in the JSONL audit log."),
};

export function createReviewsWriteTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_create_and_submit_review",
      toolset: "reviews",
      isWrite: true,
      description:
        "Bundle an App Store Version (plus optional In-App Purchase Versions) into a Review Submission and submit to Apple App Review. Automatically enforces the full FR-03.6 Pre-Submission Policy Gate (build VALID, export compliance, minOsVersionFloor, metadata policy lint, IAP readiness, and REJECTED-version acknowledgement).",
      annotations: {
        title: "Create & Submit App Review Submission (Policy-Gated)",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        versionId: z.string().min(1).describe("App Store Version UUID to submit."),
        inAppPurchaseVersionIds: z
          .array(z.string().min(1))
          .optional()
          .describe("Optional API 4.4.1 In-App Purchase Version IDs to bundle in this submission."),
        inAppPurchaseIds: z
          .array(z.string().min(1))
          .optional()
          .describe(
            "Optional numeric In-App Purchase v2 IDs; automatically resolved to their active API 4.4.1 inAppPurchaseVersionId via /v2/inAppPurchases/{id}?include=versions.",
          ),
        subscriptionVersionIds: z
          .array(z.string().min(1))
          .optional()
          .describe("Optional API 4.4.1 Subscription Version IDs to bundle in this submission."),
        acknowledgeRejectedResolved: z
          .boolean()
          .optional()
          .describe(
            "Required true if the target version is currently in REJECTED or DEVELOPER_REJECTED state.",
          ),
        allowMinOsExceedsFloor: z
          .boolean()
          .optional()
          .describe(
            "Set true only if intentionally raising minimum OS above .asc-policy.json minOsVersionFloor.",
          ),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const versionId = String(args.versionId);
        const explicitIapVersionIds = (args.inAppPurchaseVersionIds as string[] | undefined) ?? [];
        const rawIapIds = (args.inAppPurchaseIds as string[] | undefined) ?? [];
        const subVersionIds = (args.subscriptionVersionIds as string[] | undefined) ?? [];
        const client = ctx.getClient();

        // Auto-resolve numeric inAppPurchaseIds -> active API 4.4.1 inAppPurchaseVersionIds
        const resolvedIapVersionIds = new Set<string>(explicitIapVersionIds);
        const resolvedIapMap: Array<{ iapId: string; inAppPurchaseVersionId: string }> = [];
        for (const iapId of rawIapIds) {
          const iapDoc = await client.get<JsonApiDocument<JsonApiResource>>(
            `/v2/inAppPurchases/${iapId}`,
            { include: "versions", "limit[versions]": 20 },
          );
          const versionRefs =
            (iapDoc.data?.relationships?.versions?.data as Array<{ id: string }> | undefined) ?? [];
          const includedVers = (iapDoc.included ?? []).filter(
            (inc) => inc.type === "inAppPurchaseVersions",
          );
          const preferredVer =
            includedVers.find((v) => {
              const st = String(v.attributes?.state ?? "");
              return st === "READY_TO_SUBMIT" || st === "PREPARE_FOR_SUBMISSION";
            }) ?? includedVers[0];
          const resolvedVerId = preferredVer?.id ?? versionRefs[0]?.id;
          if (!resolvedVerId) {
            throw new Error(
              `Could not resolve an API 4.4.1 inAppPurchaseVersionId for IAP '${iapId}'. Ensure the IAP is configured (run asc_diagnose_iap_readiness) or pass inAppPurchaseVersionIds explicitly.`,
            );
          }
          resolvedIapVersionIds.add(resolvedVerId);
          resolvedIapMap.push({ iapId, inAppPurchaseVersionId: resolvedVerId });
        }
        const iapVersionIds = Array.from(resolvedIapVersionIds);

        // Pre-Submission Policy Gate (FR-03.6)
        const [verDoc, infosDoc, promosRes] = await Promise.all([
          client.get<JsonApiDocument<JsonApiResource>>(`/v1/appStoreVersions/${versionId}`, {
            include: "build,appStoreVersionLocalizations,appStoreReviewDetail",
            "limit[appStoreVersionLocalizations]": 50,
          }),
          client.get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/appInfos`, {
            include: "appInfoLocalizations",
            "limit[appInfoLocalizations]": 50,
            limit: 5,
          }),
          client
            .get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/promotedPurchases`, {
              limit: 50,
            })
            .catch(() => null),
        ]);

        const version = verDoc.data;
        if (!version) throw new Error(`App Store Version '${versionId}' not found.`);

        const platform = String(version.attributes?.platform ?? "IOS");
        const versionString = String(version.attributes?.versionString ?? versionId);
        const versionState = String(
          version.attributes?.appVersionState ?? version.attributes?.appStoreState ?? "UNKNOWN",
        );

        const blockers: string[] = [];

        if (
          (versionState === "REJECTED" || versionState === "DEVELOPER_REJECTED") &&
          args.acknowledgeRejectedResolved !== true
        ) {
          blockers.push(
            `Version ${versionString} is in '${versionState}'. Confirm all rejection feedback is resolved and pass acknowledgeRejectedResolved=true.`,
          );
        }

        // Attached build check
        const buildRef = version.relationships?.build?.data as { id?: string } | null | undefined;
        let attachedBuildId: string | null = buildRef?.id ?? null;
        if (!attachedBuildId) {
          blockers.push(
            `No build is attached to version ${versionString}. Attach a VALID build first.`,
          );
        } else {
          const bDoc = await client.get<JsonApiDocument<JsonApiResource>>(
            `/v1/builds/${attachedBuildId}`,
            { include: "buildBundles" },
          );
          const build = bDoc.data;
          const procState = String(build?.attributes?.processingState ?? "UNKNOWN");
          if (procState !== "VALID") {
            blockers.push(
              `Attached build '${attachedBuildId}' has processingState='${procState}' (must be VALID).`,
            );
          }
          if (build?.attributes?.expired === true) {
            blockers.push(`Attached build '${attachedBuildId}' is expired.`);
          }
          if (
            build?.attributes?.usesNonExemptEncryption === null ||
            build?.attributes?.usesNonExemptEncryption === undefined
          ) {
            blockers.push(
              `Attached build '${attachedBuildId}' has unresolved export compliance (usesNonExemptEncryption is null).`,
            );
          }
          const bb = (bDoc.included ?? []).find((i) => i.type === "buildBundles");
          const minOs =
            (build?.attributes?.minOsVersion as string | undefined) ??
            (bb?.attributes?.minimumOsVersion as string | undefined) ??
            null;
          if (
            ctx.policy.minOsVersionFloor &&
            minOs &&
            compareOsVersion(minOs, ctx.policy.minOsVersionFloor) > 0 &&
            args.allowMinOsExceedsFloor !== true
          ) {
            blockers.push(
              `Attached build requires OS ${minOs}, exceeding policy minOsVersionFloor ${ctx.policy.minOsVersionFloor}.`,
            );
          }
          attachedBuildId = build?.id ?? attachedBuildId;
        }

        // Metadata policy lint across all version + editable appInfo localizations
        const { localizationsByLocale: infoLocByLocale } = resolveTargetAppInfo(infosDoc, {
          preferEditable: true,
        });
        const verLocs = (verDoc.included ?? []).filter(
          (i) => i.type === "appStoreVersionLocalizations",
        );
        const lintInputs: LocaleMetadataInput[] = verLocs.map((vl) => {
          const loc = String(vl.attributes?.locale ?? "unknown");
          const il = infoLocByLocale.get(loc);
          return {
            locale: loc,
            name: (il?.attributes?.name as string | undefined) ?? null,
            subtitle: (il?.attributes?.subtitle as string | undefined) ?? null,
            privacyPolicyUrl: (il?.attributes?.privacyPolicyUrl as string | undefined) ?? null,
            keywords: (vl.attributes?.keywords as string | undefined) ?? null,
            promotionalText: (vl.attributes?.promotionalText as string | undefined) ?? null,
            description: (vl.attributes?.description as string | undefined) ?? null,
            whatsNew: (vl.attributes?.whatsNew as string | undefined) ?? null,
            marketingUrl: (vl.attributes?.marketingUrl as string | undefined) ?? null,
            supportUrl: (vl.attributes?.supportUrl as string | undefined) ?? null,
          };
        });
        const lint = lintLocaleMetadata(lintInputs, ctx.policy);
        for (const f of lint.findings.filter((x) => x.severity === "error")) {
          blockers.push(`[${f.guideline}] ${f.locale}.${f.field}: ${f.message}`);
        }

        // Demo credentials consistency check
        const reviewDetail = (verDoc.included ?? []).find(
          (i) => i.type === "appStoreReviewDetails",
        );
        if (
          reviewDetail?.attributes?.demoAccountRequired === true &&
          (!reviewDetail.attributes?.demoAccountName ||
            !reviewDetail.attributes?.demoAccountPassword)
        ) {
          blockers.push(
            "App Review Detail has demoAccountRequired=true, but demoAccountName or demoAccountPassword is missing.",
          );
        }

        // Incomplete draft Promoted IAP check
        if (promosRes && Array.isArray(promosRes.data)) {
          const incompletePromos = promosRes.data.filter(
            (p) => p.attributes?.state === "MISSING_METADATA",
          );
          if (incompletePromos.length > 0) {
            blockers.push(
              `${incompletePromos.length} draft Promoted IAP(s) are stuck in MISSING_METADATA (upload 1024x1024 artwork or delete draft with asc_delete_promoted_iap).`,
            );
          }
        }

        // Media assetDeliveryState COMPLETE check across ALL version localizations (screenshots & previews)
        const mediaCheckBatchSize = 4;
        for (let offset = 0; offset < verLocs.length; offset += mediaCheckBatchSize) {
          const slice = verLocs.slice(offset, offset + mediaCheckBatchSize);
          await Promise.all(
            slice.map(async (vl) => {
              if (!vl?.id) return;
              const locName = String(vl.attributes?.locale ?? vl.id);
              const [ssDoc, prevDoc] = await Promise.all([
                client
                  .get<JsonApiDocument<JsonApiResource[]>>(
                    `/v1/appStoreVersionLocalizations/${vl.id}/appScreenshotSets`,
                    { include: "appScreenshots", "limit[appScreenshots]": 50, limit: 20 },
                  )
                  .catch(() => null),
                client
                  .get<JsonApiDocument<JsonApiResource[]>>(
                    `/v1/appStoreVersionLocalizations/${vl.id}/appPreviewSets`,
                    { include: "appPreviews", "limit[appPreviews]": 50, limit: 20 },
                  )
                  .catch(() => null),
              ]);

              for (const inc of ssDoc?.included ?? []) {
                if (inc.type !== "appScreenshots") continue;
                const delivery = (inc.attributes?.assetDeliveryState ?? {}) as {
                  state?: string;
                };
                if (delivery.state && delivery.state !== "COMPLETE") {
                  blockers.push(
                    `Screenshot '${String(inc.attributes?.fileName ?? inc.id)}' (${locName}) is still in state '${delivery.state}' (must reach COMPLETE before submission).`,
                  );
                }
              }
              for (const inc of prevDoc?.included ?? []) {
                if (inc.type !== "appPreviews") continue;
                const delivery = (inc.attributes?.assetDeliveryState ?? {}) as {
                  state?: string;
                };
                if (delivery.state && delivery.state !== "COMPLETE") {
                  blockers.push(
                    `App Preview '${String(inc.attributes?.fileName ?? inc.id)}' (${locName}) is still in state '${delivery.state}' (must reach COMPLETE before submission).`,
                  );
                }
              }
            }),
          );
        }

        if (blockers.length > 0) {
          throw new Error(
            `Pre-submission policy gate BLOCKED review submission (${blockers.length} blocker(s)):\n- ${blockers.join("\n- ")}`,
          );
        }

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_create_and_submit_review",
          method: "POST",
          path: "/v1/reviewSubmissions",
          resourceId: versionId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({
            appId,
            platform,
            versionId,
            versionString,
            versionState,
            attachedBuildId,
            inAppPurchaseVersionIds: iapVersionIds,
            ...(resolvedIapMap.length > 0 ? { resolvedInAppPurchases: resolvedIapMap } : {}),
            subscriptionVersionIds: subVersionIds,
            policyGatePassed: true,
            policyWarnings: lint.warningCount,
          }),
          execute: async () => {
            // Reuse an existing open READY_FOR_REVIEW draft submission on (appId, platform) if one already exists
            let existingDraftId: string | undefined;
            const existingAttachedKeys = new Set<string>();
            const openSubsDoc = await client
              .get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/reviewSubmissions`, {
                "filter[platform]": platform,
                "filter[state]": "READY_FOR_REVIEW",
                include: "items",
                "limit[items]": 50,
                limit: 5,
              })
              .catch(() => null);

            if (openSubsDoc && Array.isArray(openSubsDoc.data)) {
              const draft = openSubsDoc.data.find(
                (s) =>
                  s.type === "reviewSubmissions" &&
                  s.attributes?.state === "READY_FOR_REVIEW" &&
                  (!s.attributes?.platform || s.attributes.platform === platform),
              );
              if (draft?.id) {
                existingDraftId = draft.id;
                const itemIds = new Set(
                  (
                    (draft.relationships?.items?.data as Array<{ id: string }> | undefined) ?? []
                  ).map((r) => r.id),
                );
                // Apple omits relationship data on included reviewSubmissionItems from /v1/apps/{id}/reviewSubmissions.
                // Query /v1/reviewSubmissions/{draftId}/items directly to hydrate attached target IDs reliably.
                const hydratedItemsDoc = await client
                  .get<JsonApiDocument<JsonApiResource[]>>(
                    `/v1/reviewSubmissions/${draft.id}/items`,
                    {
                      include: "appStoreVersion,inAppPurchaseVersion,subscriptionVersion",
                      limit: 50,
                    },
                  )
                  .catch(() => null);
                const itemResources =
                  hydratedItemsDoc &&
                  Array.isArray(hydratedItemsDoc.data) &&
                  hydratedItemsDoc.data.length > 0
                    ? hydratedItemsDoc.data
                    : (openSubsDoc.included ?? []).filter(
                        (inc) => inc.type === "reviewSubmissionItems" && itemIds.has(inc.id),
                      );
                for (const inc of itemResources) {
                  const av = (
                    inc.relationships?.appStoreVersion?.data as { id?: string } | undefined
                  )?.id;
                  if (av) existingAttachedKeys.add(`appStoreVersion:${av}`);
                  const iv = (
                    inc.relationships?.inAppPurchaseVersion?.data as { id?: string } | undefined
                  )?.id;
                  if (iv) existingAttachedKeys.add(`inAppPurchaseVersion:${iv}`);
                  const sv = (
                    inc.relationships?.subscriptionVersion?.data as { id?: string } | undefined
                  )?.id;
                  if (sv) existingAttachedKeys.add(`subscriptionVersion:${sv}`);
                }
              }
            }

            let submissionId = existingDraftId;
            if (!submissionId) {
              const subDoc = await client.post<JsonApiDocument<JsonApiResource>>(
                "/v1/reviewSubmissions",
                {
                  data: {
                    type: "reviewSubmissions",
                    attributes: { platform },
                    relationships: { app: { data: { type: "apps", id: appId } } },
                  },
                },
              );
              submissionId = subDoc.data?.id;
            }
            if (!submissionId) throw new Error("Apple did not return reviewSubmission ID.");

            const portalUrl = `https://appstoreconnect.apple.com/apps/${appId}/distribution/reviewsubmissions/details/${submissionId}`;
            const attachedItems: Array<{ type: string; id: string; itemId?: string }> = [];

            try {
              // Attach App Store Version (skip if already attached to reused draft)
              if (!existingAttachedKeys.has(`appStoreVersion:${versionId}`)) {
                const verItem = await client.post<JsonApiDocument<JsonApiResource>>(
                  "/v1/reviewSubmissionItems",
                  {
                    data: {
                      type: "reviewSubmissionItems",
                      relationships: {
                        reviewSubmission: {
                          data: { type: "reviewSubmissions", id: submissionId },
                        },
                        appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
                      },
                    },
                  },
                );
                attachedItems.push({
                  type: "appStoreVersion",
                  id: versionId,
                  itemId: verItem.data?.id,
                });
              } else {
                attachedItems.push({ type: "appStoreVersion", id: versionId });
              }

              // Attach optional API 4.4.1 In-App Purchase Versions
              for (const iapVerId of iapVersionIds) {
                if (!existingAttachedKeys.has(`inAppPurchaseVersion:${iapVerId}`)) {
                  const iapItem = await client.post<JsonApiDocument<JsonApiResource>>(
                    "/v1/reviewSubmissionItems",
                    {
                      data: {
                        type: "reviewSubmissionItems",
                        relationships: {
                          reviewSubmission: {
                            data: { type: "reviewSubmissions", id: submissionId },
                          },
                          inAppPurchaseVersion: {
                            data: { type: "inAppPurchaseVersions", id: iapVerId },
                          },
                        },
                      },
                    },
                  );
                  attachedItems.push({
                    type: "inAppPurchaseVersion",
                    id: iapVerId,
                    itemId: iapItem.data?.id,
                  });
                } else {
                  attachedItems.push({ type: "inAppPurchaseVersion", id: iapVerId });
                }
              }

              // Attach optional API 4.4.1 Subscription Versions
              for (const subVerId of subVersionIds) {
                if (!existingAttachedKeys.has(`subscriptionVersion:${subVerId}`)) {
                  const subItem = await client.post<JsonApiDocument<JsonApiResource>>(
                    "/v1/reviewSubmissionItems",
                    {
                      data: {
                        type: "reviewSubmissionItems",
                        relationships: {
                          reviewSubmission: {
                            data: { type: "reviewSubmissions", id: submissionId },
                          },
                          subscriptionVersion: {
                            data: { type: "subscriptionVersions", id: subVerId },
                          },
                        },
                      },
                    },
                  );
                  attachedItems.push({
                    type: "subscriptionVersion",
                    id: subVerId,
                    itemId: subItem.data?.id,
                  });
                } else {
                  attachedItems.push({ type: "subscriptionVersion", id: subVerId });
                }
              }

              // Submit for review
              const finalDoc = await client.patch<JsonApiDocument<JsonApiResource>>(
                `/v1/reviewSubmissions/${submissionId}`,
                {
                  data: {
                    type: "reviewSubmissions",
                    id: submissionId,
                    attributes: { submitted: true },
                  },
                },
              );

              return {
                submissionId,
                reusedExistingDraft: Boolean(existingDraftId),
                state: finalDoc.data?.attributes?.state ?? "WAITING_FOR_REVIEW",
                attachedItems,
                portalUrl,
              };
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              throw new Error(
                `${msg} (Draft reviewSubmission '${submissionId}' has ${attachedItems.length} attached item(s); inspect at ${portalUrl} or re-run asc_create_and_submit_review to resume.)`,
              );
            }
          },
        });

        return okResult(
          dryRun
            ? `Dry-run PASSED pre-submission policy gate for ${platform} v${versionString} (${1 + iapVersionIds.length + subVersionIds.length} item(s) ready to submit).`
            : `Submitted ${platform} v${versionString} to Apple App Review (submission ID: ${String((result as { submissionId?: string }).submissionId)}).`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_cancel_review_submission",
      toolset: "reviews",
      isWrite: true,
      description:
        "Withdraw an active WAITING_FOR_REVIEW submission (PATCH /v1/reviewSubmissions/{id} canceled=true). Warns about bundled IAP state reset and requires acknowledgeWithdrawsReview=true.",
      annotations: {
        title: "Cancel / Withdraw App Review Submission",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        submissionId: z.string().min(1).describe("Review Submission UUID."),
        acknowledgeWithdrawsReview: z
          .boolean()
          .optional()
          .describe(
            "Required true for live execution: confirms losing current Apple Review queue position.",
          ),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const submissionId = String(args.submissionId);
        const client = ctx.getClient();

        const current = await client.get<JsonApiDocument<JsonApiResource>>(
          `/v1/reviewSubmissions/${submissionId}`,
          { include: "items", "limit[items]": 50 },
        );
        const state = String(current.data?.attributes?.state ?? "UNKNOWN");
        const itemCount = (current.included ?? []).filter(
          (i) => i.type === "reviewSubmissionItems",
        ).length;
        const warning =
          itemCount > 1
            ? `This submission bundles ${itemCount} items (likely including first-time IAPs). Withdrawing resets bundled items out of review.`
            : "Withdrawing forfeits your current position in Apple's review queue.";

        if (args.dryRun !== true) {
          requireExplicitAck(
            args.acknowledgeWithdrawsReview,
            "acknowledgeWithdrawsReview",
            warning,
          );
        }

        const path = `/v1/reviewSubmissions/${submissionId}`;
        const body = {
          data: { type: "reviewSubmissions", id: submissionId, attributes: { canceled: true } },
        };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_cancel_review_submission",
          method: "PATCH",
          path,
          resourceId: submissionId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ submissionId, currentState: state, itemCount, warning, body }),
          execute: async () => {
            const doc = await client.patch<JsonApiDocument<JsonApiResource>>(path, body);
            return {
              submissionId,
              state: doc.data?.attributes?.state ?? "CANCELING",
              warning,
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would cancel review submission '${submissionId}' (current state=${state}).`
            : `Canceled review submission '${submissionId}'.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_release_version",
      toolset: "reviews",
      isWrite: true,
      description:
        "Manually release an approved App Store Version live to customers (POST /v1/appStoreVersionReleaseRequests). Verifies state === PENDING_DEVELOPER_RELEASE and requires acknowledgeIrreversible=true.",
      annotations: {
        title: "Manually Release Approved App Version Live (Irreversible)",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        versionId: z.string().min(1).describe("Approved App Store Version UUID."),
        acknowledgeIrreversible: z
          .boolean()
          .optional()
          .describe(
            "Required true for live execution: confirms releasing this version publicly to the App Store.",
          ),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const versionId = String(args.versionId);
        const client = ctx.getClient();

        const vDoc = await client.get<JsonApiDocument<JsonApiResource>>(
          `/v1/appStoreVersions/${versionId}`,
        );
        const state = String(
          vDoc.data?.attributes?.appVersionState ??
            vDoc.data?.attributes?.appStoreState ??
            "UNKNOWN",
        );
        const versionString = String(vDoc.data?.attributes?.versionString ?? versionId);

        if (state !== "PENDING_DEVELOPER_RELEASE") {
          throw new Error(
            `Cannot release version ${versionString}: current state is '${state}' (Apple requires 'PENDING_DEVELOPER_RELEASE').`,
          );
        }

        if (args.dryRun !== true) {
          requireExplicitAck(
            args.acknowledgeIrreversible,
            "acknowledgeIrreversible",
            `Releasing version ${versionString} publishes it live to the App Store and cannot be undone.`,
          );
        }

        const body = {
          data: {
            type: "appStoreVersionReleaseRequests",
            relationships: {
              appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
            },
          },
        };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_release_version",
          method: "POST",
          path: "/v1/appStoreVersionReleaseRequests",
          resourceId: versionId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ versionId, versionString, state, body }),
          execute: async () => {
            const doc = await client.post<JsonApiDocument<JsonApiResource>>(
              "/v1/appStoreVersionReleaseRequests",
              body,
            );
            return { releaseRequestId: doc.data?.id, versionId, versionString, released: true };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: version ${versionString} is PENDING_DEVELOPER_RELEASE and ready for manual release.`
            : `Triggered manual App Store release for version ${versionString}.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_set_phased_release",
      toolset: "reviews",
      isWrite: true,
      description:
        "Configure or control Apple's 7-day Phased Release for an App Store Version (start, pause, resume, complete, or delete).",
      annotations: {
        title: "Manage 7-Day Phased Release",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        versionId: z.string().min(1).describe("App Store Version UUID."),
        action: z
          .enum(["start", "pause", "resume", "complete", "delete"])
          .describe("Phased release action."),
        phasedReleaseId: z
          .string()
          .optional()
          .describe(
            "Existing appStoreVersionPhasedRelease ID (auto-resolved from version if omitted).",
          ),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const versionId = String(args.versionId);
        const action = args.action as "start" | "pause" | "resume" | "complete" | "delete";
        const client = ctx.getClient();

        let phasedId = args.phasedReleaseId as string | undefined;
        if (!phasedId && action !== "start") {
          const vDoc = await client.get<JsonApiDocument<JsonApiResource>>(
            `/v1/appStoreVersions/${versionId}`,
            { include: "appStoreVersionPhasedRelease" },
          );
          phasedId = (vDoc.included ?? []).find(
            (i) => i.type === "appStoreVersionPhasedReleases",
          )?.id;
          if (!phasedId) {
            throw new Error(`No phased release record exists on version '${versionId}'.`);
          }
        }

        const stateByAction: Record<string, string> = {
          start: "ACTIVE",
          pause: "PAUSED",
          resume: "ACTIVE",
          complete: "COMPLETE",
        };

        const method = action === "start" ? "POST" : action === "delete" ? "DELETE" : "PATCH";
        const path =
          action === "start"
            ? "/v1/appStoreVersionPhasedReleases"
            : `/v1/appStoreVersionPhasedReleases/${phasedId}`;
        const body =
          action === "start"
            ? {
                data: {
                  type: "appStoreVersionPhasedReleases",
                  attributes: { phasedReleaseState: "ACTIVE" },
                  relationships: {
                    appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
                  },
                },
              }
            : action === "delete"
              ? undefined
              : {
                  data: {
                    type: "appStoreVersionPhasedReleases",
                    id: phasedId,
                    attributes: { phasedReleaseState: stateByAction[action] },
                  },
                };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_set_phased_release",
          method,
          path,
          resourceId: phasedId ?? versionId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ versionId, action, method, path, body }),
          execute: async () => {
            if (method === "DELETE") {
              await client.delete(path);
              return { versionId, phasedReleaseId: phasedId, deleted: true };
            }
            const res = await client.requestJson<JsonApiDocument<JsonApiResource>>({
              method,
              path,
              body,
            });
            return {
              id: res.data.data?.id ?? phasedId,
              phasedReleaseState:
                res.data.data?.attributes?.phasedReleaseState ?? stateByAction[action],
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would ${action} phased release on version '${versionId}'.`
            : `Executed phased release '${action}' on version '${versionId}'.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_execute_launch_cutover",
      toolset: "reviews",
      isWrite: true,
      description:
        "Coordinated fail-stop launch cutover orchestrator: (1) verifies PENDING_DEVELOPER_RELEASE + approved IAPs, (2) optionally enables Family Sharing, (3) optionally executes & verifies App Price cutover, and (4) only if every prior step succeeds, triggers manual or 7-day phased release. Halts immediately on any failure before releasing.",
      annotations: {
        title: "Execute Coordinated Fail-Stop Launch Cutover (Irreversible)",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        versionId: z.string().min(1).describe("Approved App Store Version UUID to launch."),
        enableFamilySharingIapIds: z
          .array(z.string().min(1))
          .optional()
          .describe("Optional approved IAP IDs on which to enable Family Sharing before release."),
        appPriceCutover: z
          .object({
            baseTerritory: z.string().default("USA"),
            pricePointId: z.string().min(1),
            expectedCustomerPrice: z
              .string()
              .optional()
              .describe(
                "Optional verification target (e.g. '0.0' for Free) checked live after cutover.",
              ),
          })
          .optional()
          .describe(
            "Optional atomic App Base Price replacement executed & verified BEFORE release.",
          ),
        releaseMode: z
          .enum(["manual", "phased", "none"])
          .default("manual")
          .describe("Final release action after cutover steps succeed (default 'manual')."),
        acknowledgeIrreversible: z
          .boolean()
          .optional()
          .describe(
            "Required true for live execution: confirms irreversible Family Sharing / price cutover / App Store release.",
          ),
        ...writeGateSchema,
      },
      async handler(args, ctx, progress) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const versionId = String(args.versionId);
        const familyIapIds = (args.enableFamilySharingIapIds as string[] | undefined) ?? [];
        const priceCutover = args.appPriceCutover as
          | { baseTerritory?: string; pricePointId: string; expectedCustomerPrice?: string }
          | undefined;
        const releaseMode =
          (args.releaseMode as "manual" | "phased" | "none" | undefined) ?? "manual";
        const client = ctx.getClient();

        // Pre-flight verification BEFORE any mutations
        const vDoc = await client.get<JsonApiDocument<JsonApiResource>>(
          `/v1/appStoreVersions/${versionId}`,
          releaseMode === "phased" ? { include: "appStoreVersionPhasedRelease" } : undefined,
        );
        const existingPhasedId = (vDoc.included ?? []).find(
          (i) => i.type === "appStoreVersionPhasedReleases",
        )?.id;
        const vState = String(
          vDoc.data?.attributes?.appVersionState ??
            vDoc.data?.attributes?.appStoreState ??
            "UNKNOWN",
        );
        const versionString = String(vDoc.data?.attributes?.versionString ?? versionId);
        if (releaseMode !== "none" && vState !== "PENDING_DEVELOPER_RELEASE") {
          throw new Error(
            `Launch cutover aborted at pre-flight: version ${versionString} is in state '${vState}' (must be 'PENDING_DEVELOPER_RELEASE' before launch cutover).`,
          );
        }

        const iapChecks: Array<{ id: string; state: string; familySharable: boolean }> = [];
        for (const iapId of familyIapIds) {
          const iapDoc = await client.get<JsonApiDocument<JsonApiResource>>(
            `/v2/inAppPurchases/${iapId}`,
          );
          const st = String(iapDoc.data?.attributes?.state ?? "UNKNOWN");
          if (st === "WAITING_FOR_REVIEW" || st === "IN_REVIEW") {
            throw new Error(
              `Launch cutover aborted at pre-flight: IAP '${iapId}' is still locked in '${st}' (cannot toggle Family Sharing).`,
            );
          }
          iapChecks.push({
            id: iapId,
            state: st,
            familySharable: iapDoc.data?.attributes?.familySharable === true,
          });
        }

        const plannedSteps: string[] = [];
        for (const ic of iapChecks) {
          if (!ic.familySharable) {
            plannedSteps.push(`Enable irreversible Family Sharing on IAP '${ic.id}'`);
          }
        }
        if (priceCutover) {
          plannedSteps.push(
            `Replace App Price Schedule (base=${(priceCutover.baseTerritory ?? "USA").toUpperCase()}, pricePointId='${priceCutover.pricePointId}') and verify live schedule`,
          );
        }
        if (releaseMode === "phased") {
          plannedSteps.push(
            `Enable 7-day Phased Release and release version ${versionString} live`,
          );
        } else if (releaseMode === "manual") {
          plannedSteps.push(`Trigger Manual App Store release for version ${versionString}`);
        }

        if (args.dryRun !== true) {
          requireExplicitAck(
            args.acknowledgeIrreversible,
            "acknowledgeIrreversible",
            `Launch cutover executes irreversible production actions: ${plannedSteps.join(" -> ")}.`,
          );
        }

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_execute_launch_cutover",
          method: "POST",
          path: "/v1/appStoreVersionReleaseRequests",
          resourceId: versionId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({
            appId,
            versionId,
            versionString,
            versionState: vState,
            iapChecks,
            plannedSteps,
            failStopPolicy:
              "If any step fails, execution halts immediately and NEVER proceeds to release.",
          }),
          execute: async () => {
            const completedSteps: Array<{
              step: string;
              status: "ok" | "skipped";
              detail?: unknown;
            }> = [];
            const total = Math.max(1, plannedSteps.length);
            let stepNo = 0;

            const matchesExpectedPrice = (
              verifiedPrices: string[],
              expectedRaw: string,
            ): boolean => {
              const expTrim = expectedRaw.trim();
              if (verifiedPrices.includes(expTrim)) return true;
              const expNum = Number.parseFloat(expTrim);
              if (!Number.isFinite(expNum)) return false;
              return verifiedPrices.some((p) => {
                const got = Number.parseFloat(p);
                return Number.isFinite(got) && Math.abs(got - expNum) < 0.0001;
              });
            };

            try {
              // Step A: Family Sharing
              for (const ic of iapChecks) {
                if (ic.familySharable) {
                  completedSteps.push({
                    step: `family_sharing:${ic.id}`,
                    status: "skipped",
                    detail: "already enabled",
                  });
                  continue;
                }
                await client.patch(`/v2/inAppPurchases/${ic.id}`, {
                  data: { type: "inAppPurchases", id: ic.id, attributes: { familySharable: true } },
                });
                stepNo += 1;
                completedSteps.push({ step: `family_sharing:${ic.id}`, status: "ok" });
                await progress.report(stepNo, total, `Enabled Family Sharing on IAP ${ic.id}`);
              }

              // Step B: App Base Price Cutover + Live Verification
              if (priceCutover) {
                const baseTerr = (priceCutover.baseTerritory ?? "USA").toUpperCase();
                const priceId = `\${cutover-price-${0}}`;
                const schedDoc = await client.post<JsonApiDocument<JsonApiResource>>(
                  "/v1/appPriceSchedules",
                  {
                    data: {
                      type: "appPriceSchedules",
                      relationships: {
                        app: { data: { type: "apps", id: appId } },
                        baseTerritory: { data: { type: "territories", id: baseTerr } },
                        manualPrices: { data: [{ type: "appPrices", id: priceId }] },
                      },
                    },
                    included: [
                      { type: "territories", id: baseTerr },
                      {
                        type: "appPrices",
                        id: priceId,
                        attributes: {},
                        relationships: {
                          appPricePoint: {
                            data: { type: "appPricePoints", id: priceCutover.pricePointId },
                          },
                        },
                      },
                    ],
                  },
                );
                const scheduleId =
                  schedDoc.data?.id && schedDoc.data.id !== "ok" ? schedDoc.data.id : appId;

                // Verify live price schedule reflects updated price before releasing!
                const verifyDoc = await client.get<JsonApiDocument<JsonApiResource[]>>(
                  `/v1/appPriceSchedules/${scheduleId}/manualPrices`,
                  { include: "appPricePoint", limit: 10 },
                );
                const verifiedPrices = (verifyDoc.included ?? [])
                  .filter((i) => i.type === "appPricePoints")
                  .map((pp) => String(pp.attributes?.customerPrice ?? ""));

                if (
                  priceCutover.expectedCustomerPrice !== undefined &&
                  !matchesExpectedPrice(verifiedPrices, priceCutover.expectedCustomerPrice)
                ) {
                  throw new Error(
                    `Fail-stop halt BEFORE release: expected live customerPrice '${priceCutover.expectedCustomerPrice}', but Apple returned [${verifiedPrices.join(", ")}]. Version was NOT released.`,
                  );
                }

                stepNo += 1;
                completedSteps.push({
                  step: "app_price_cutover",
                  status: "ok",
                  detail: { baseTerritory: baseTerr, verifiedPrices },
                });
                await progress.report(stepNo, total, "App Price Cutover verified live");
              }

              // Step C: Final Release (only reached if Steps A & B succeeded!)
              if (releaseMode === "phased") {
                if (existingPhasedId) {
                  await client.patch(`/v1/appStoreVersionPhasedReleases/${existingPhasedId}`, {
                    data: {
                      type: "appStoreVersionPhasedReleases",
                      id: existingPhasedId,
                      attributes: { phasedReleaseState: "ACTIVE" },
                    },
                  });
                } else {
                  await client.post("/v1/appStoreVersionPhasedReleases", {
                    data: {
                      type: "appStoreVersionPhasedReleases",
                      attributes: { phasedReleaseState: "ACTIVE" },
                      relationships: {
                        appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
                      },
                    },
                  });
                }
              }
              if (releaseMode === "manual" || releaseMode === "phased") {
                await client.post("/v1/appStoreVersionReleaseRequests", {
                  data: {
                    type: "appStoreVersionReleaseRequests",
                    relationships: {
                      appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
                    },
                  },
                });
                stepNo += 1;
                completedSteps.push({ step: `release:${releaseMode}`, status: "ok" });
                await progress.report(
                  stepNo,
                  total,
                  `Released version ${versionString} (${releaseMode})`,
                );
              }
            } catch (err) {
              const priorMutations = completedSteps
                .filter((s) => s.status === "ok")
                .map((s) => s.step);
              if (priorMutations.length > 0) {
                const msg = err instanceof Error ? err.message : String(err);
                throw new Error(
                  `${msg} (Completed steps before halt: ${priorMutations.join(", ")})`,
                );
              }
              throw err;
            }

            return { appId, versionId, versionString, releaseMode, completedSteps };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run PASSED launch cutover pre-flight for v${versionString}: ${plannedSteps.length} ordered step(s) planned.`
            : `Launch cutover SUCCEEDED for v${versionString} (${(result as { completedSteps: unknown[] }).completedSteps.length} step(s) completed).`,
          { dryRun, ...result },
        );
      },
    },
  ];
}
