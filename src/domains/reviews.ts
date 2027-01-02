// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { okResult, type RegisteredToolSpec, resolveAppId } from "../tools/types.js";

export function createReviewsReadTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_list_review_submissions",
      toolset: "reviews",
      isWrite: false,
      description:
        "List App Review submissions for an app along with all bundled items (appStoreVersion, IAPs, events, CPPs) and each item's state (READY_FOR_REVIEW, UNRESOLVED_ISSUES, COMPLETE).",
      annotations: {
        title: "List App Review Submissions & Bundled Items",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        platform: z
          .enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"])
          .optional()
          .describe("Optional platform filter."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Max submissions to return (default 10)."),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const client = ctx.getClient();
        const doc = await client.get<JsonApiDocument<JsonApiResource[]>>(
          `/v1/apps/${appId}/reviewSubmissions`,
          {
            "filter[platform]": args.platform as string | undefined,
            include: "items,appStoreVersionForReview",
            "limit[items]": 50,
            limit: (args.limit as number | undefined) ?? 10,
          },
        );

        const itemMap = new Map<string, JsonApiResource>();
        for (const inc of doc.included ?? []) {
          if (inc.type === "reviewSubmissionItems") itemMap.set(inc.id, inc);
        }

        const rawSubs = Array.isArray(doc.data) ? doc.data : [];
        // Apple's /v1/apps/{id}/reviewSubmissions?include=items omits relationship data on included reviewSubmissionItems.
        // Hydrate item relationship linkage on the latest submissions (bounded to 5) when included items lack target IDs.
        const subsNeedingHydration = rawSubs
          .filter((sub) => {
            const refs =
              (sub.relationships?.items?.data as Array<{ id: string }> | undefined) ?? [];
            return refs.some((ref) => {
              const it = itemMap.get(ref.id);
              const rels = it?.relationships;
              return !(
                rels?.appStoreVersion?.data ||
                rels?.inAppPurchaseVersion?.data ||
                rels?.inAppPurchase?.data ||
                rels?.subscriptionVersion?.data ||
                rels?.appEvent?.data ||
                rels?.appCustomProductPageVersion?.data
              );
            });
          })
          .slice(0, 5);

        if (subsNeedingHydration.length > 0) {
          await Promise.allSettled(
            subsNeedingHydration.map(async (sub) => {
              const itemsDoc = await client.get<JsonApiDocument<JsonApiResource[]>>(
                `/v1/reviewSubmissions/${sub.id}/items`,
                {
                  include:
                    "appStoreVersion,inAppPurchaseVersion,subscriptionVersion,appEvent,appCustomProductPageVersion",
                  limit: 50,
                },
              );
              for (const hydrated of Array.isArray(itemsDoc.data) ? itemsDoc.data : []) {
                itemMap.set(hydrated.id, hydrated);
              }
            }),
          );
        }

        const submissions = rawSubs.map((sub) => {
          const itemRefs =
            (sub.relationships?.items?.data as Array<{ id: string }> | undefined) ?? [];
          const versionForReviewId =
            (
              sub.relationships?.appStoreVersionForReview?.data as
                | { id?: string }
                | null
                | undefined
            )?.id ?? null;
          const items = itemRefs.map((ref) => {
            const it = itemMap.get(ref.id);
            const iapVersionId =
              (it?.relationships?.inAppPurchaseVersion?.data as { id?: string } | null | undefined)
                ?.id ?? null;
            const legacyIapId =
              (it?.relationships?.inAppPurchase?.data as { id?: string } | null | undefined)?.id ??
              null;
            return {
              id: ref.id,
              state: it?.attributes?.state ?? null,
              appStoreVersionId:
                (it?.relationships?.appStoreVersion?.data as { id?: string } | null | undefined)
                  ?.id ?? null,
              inAppPurchaseVersionId: iapVersionId,
              inAppPurchaseId: iapVersionId ?? legacyIapId,
              subscriptionVersionId:
                (it?.relationships?.subscriptionVersion?.data as { id?: string } | null | undefined)
                  ?.id ?? null,
              appEventId:
                (it?.relationships?.appEvent?.data as { id?: string } | null | undefined)?.id ??
                null,
              customProductPageVersionId:
                (
                  it?.relationships?.appCustomProductPageVersion?.data as
                    | { id?: string }
                    | null
                    | undefined
                )?.id ?? null,
            };
          });
          return {
            id: sub.id,
            platform: sub.attributes?.platform,
            state: sub.attributes?.state,
            submittedDate: sub.attributes?.submittedDate ?? null,
            appStoreVersionForReviewId: versionForReviewId,
            itemCount: items.length,
            items,
            portalUrl: `https://appstoreconnect.apple.com/apps/${appId}/distribution/reviewsubmissions/details/${sub.id}`,
          };
        });

        return okResult(`Found ${submissions.length} App Review submission(s) for app ${appId}.`, {
          appId,
          count: submissions.length,
          submissions,
        });
      },
    },
    {
      name: "asc_get_portal_action_links",
      toolset: "reviews",
      isWrite: false,
      description:
        "Generate exact App Store Connect web portal deep links for surfaces Apple does not expose via public REST API (Resolution Center threads, App Privacy publish state, Agreements/Tax/Banking, Analytics Campaign Links, Expedited Review).",
      annotations: {
        title: "Get App Store Connect Portal Deep Links",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        platform: z
          .enum(["ios", "macos", "tvos", "visionos"])
          .optional()
          .describe("Platform slug for inflight version & TestFlight links (default 'macos')."),
        submissionId: z
          .string()
          .optional()
          .describe(
            "Optional Review Submission UUID to link directly to Resolution Center details.",
          ),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const policyPlatformSlugMap: Record<string, string> = {
          IOS: "ios",
          MAC_OS: "macos",
          TV_OS: "tvos",
          VISION_OS: "visionos",
        };
        const defaultSlug =
          (ctx.policy.defaultPlatform
            ? policyPlatformSlugMap[ctx.policy.defaultPlatform]
            : undefined) ?? "macos";
        const platform = (args.platform as string | undefined) ?? defaultSlug;
        const submissionId = args.submissionId as string | undefined;

        const links = {
          inflightVersion: `https://appstoreconnect.apple.com/apps/${appId}/distribution/${platform}/version/inflight`,
          reviewSubmissions: `https://appstoreconnect.apple.com/apps/${appId}/distribution/reviewsubmissions`,
          ...(submissionId
            ? {
                resolutionCenterSubmission: `https://appstoreconnect.apple.com/apps/${appId}/distribution/reviewsubmissions/details/${submissionId}`,
              }
            : {}),
          appPrivacyPublish: `https://appstoreconnect.apple.com/apps/${appId}/distribution/privacy`,
          appInformation: `https://appstoreconnect.apple.com/apps/${appId}/distribution/info`,
          pricingAndAvailability: `https://appstoreconnect.apple.com/apps/${appId}/distribution/pricing`,
          inAppPurchases: `https://appstoreconnect.apple.com/apps/${appId}/distribution/iaps`,
          accessibilityLabels: `https://appstoreconnect.apple.com/apps/${appId}/distribution/accessibility`,
          featuringNominations: `https://appstoreconnect.apple.com/apps/${appId}/distribution/nominations`,
          testflight: `https://appstoreconnect.apple.com/apps/${appId}/testflight/${platform}`,
          agreementsTaxBanking: "https://appstoreconnect.apple.com/business",
          analyticsCampaignLinks: `https://appstoreconnect.apple.com/analytics/app/d30/${appId}/sources/list`,
          expeditedReviewForm: "https://developer.apple.com/contact/app-store/?topic=expedite",
        };

        return okResult(
          `Generated App Store Connect portal deep links for app ${appId} (zero API calls required).`,
          {
            appId,
            note: "Apple does not expose Resolution Center messages, App Privacy publish state, Agreements/Tax/Banking, Campaign Link creation, or Expedited Review via the public App Store Connect REST API. Use these exact deep links.",
            links,
          },
        );
      },
    },
    {
      name: "asc_prepare_resolution_reply",
      toolset: "reviews",
      isWrite: false,
      description:
        "Draft a clear, structured App Review Resolution Center reply for a rejected submission and return the exact portal URL where the user can paste and send it (Apple has no public API for posting Resolution Center replies).",
      annotations: {
        title: "Prepare App Review Resolution Center Reply Draft",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        submissionId: z.string().min(1).describe("Rejected Review Submission UUID."),
        guideline: z
          .string()
          .min(1)
          .describe("Cited Apple Guideline (e.g. 'Guideline 5.2.5' or 'Guideline 2.3.7')."),
        versionString: z.string().min(1).describe("App version string (e.g. '1.0.2')."),
        buildNumber: z
          .string()
          .optional()
          .describe("Optional build number if a new binary was attached."),
        changesMade: z
          .array(z.string().min(1))
          .min(1)
          .describe("Concrete bullet list of fixes applied to address the rejection."),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const submissionId = String(args.submissionId);
        const guideline = String(args.guideline);
        const versionString = String(args.versionString);
        const buildNumber = args.buildNumber as string | undefined;
        const changesMade = args.changesMade as string[];

        const buildLabel = buildNumber ? ` (build ${buildNumber})` : "";
        const replyText = [
          "Hello App Review Team,",
          "",
          `Thank you for reviewing version ${versionString}${buildLabel} and providing clear feedback regarding ${guideline}.`,
          "",
          "We have made the following updates to address every point raised:",
          ...changesMade.map((c, idx) => `${idx + 1}. ${c}`),
          "",
          "Please let us know if any additional information would be helpful for re-review.",
          "",
          "Best regards,",
          "Developer Team",
        ].join("\n");

        const portalUrl = `https://appstoreconnect.apple.com/apps/${appId}/distribution/reviewsubmissions/details/${submissionId}`;

        return okResult(
          `Prepared Resolution Center reply for ${guideline}. Open ${portalUrl} to post it.`,
          { appId, submissionId, guideline, portalUrl, replyText },
        );
      },
    },
  ];
}
