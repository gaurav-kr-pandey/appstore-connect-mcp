// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { okResult, type RegisteredToolSpec, resolveAppId } from "../tools/types.js";

export function createVersionsReadTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_list_versions",
      toolset: "versions",
      isWrite: false,
      description:
        "List App Store versions for an app with platform, versionString, appVersionState, releaseType, copyright, and attached build ID.",
      annotations: {
        title: "List App Store Versions",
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
        versionState: z
          .string()
          .optional()
          .describe(
            "Optional state filter (e.g. 'PREPARE_FOR_SUBMISSION', 'WAITING_FOR_REVIEW', 'READY_FOR_SALE').",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Max versions to return (default 20)."),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const client = ctx.getClient();
        const doc = await client.get<JsonApiDocument<JsonApiResource[]>>(
          `/v1/apps/${appId}/appStoreVersions`,
          {
            "filter[platform]": args.platform as string | undefined,
            "filter[appVersionState]": args.versionState as string | undefined,
            include: "build",
            limit: (args.limit as number | undefined) ?? 20,
          },
        );

        const buildMap = new Map<string, JsonApiResource>();
        for (const inc of doc.included ?? []) {
          if (inc.type === "builds") buildMap.set(inc.id, inc);
        }

        const versions = (Array.isArray(doc.data) ? doc.data : []).map((v) => {
          const relBuild = v.relationships?.build?.data as { id?: string } | null | undefined;
          const build = relBuild?.id ? buildMap.get(relBuild.id) : undefined;
          return {
            id: v.id,
            versionString: v.attributes?.versionString,
            platform: v.attributes?.platform,
            appVersionState: v.attributes?.appVersionState ?? v.attributes?.appStoreState,
            releaseType: v.attributes?.releaseType,
            earliestReleaseDate: v.attributes?.earliestReleaseDate,
            copyright: v.attributes?.copyright,
            createdDate: v.attributes?.createdDate,
            build: build
              ? {
                  id: build.id,
                  buildNumber: build.attributes?.version,
                  processingState: build.attributes?.processingState,
                  minOsVersion: build.attributes?.minOsVersion,
                  usesNonExemptEncryption: build.attributes?.usesNonExemptEncryption,
                }
              : relBuild?.id
                ? { id: relBuild.id }
                : null,
          };
        });

        return okResult(`Found ${versions.length} App Store version(s) for app ${appId}.`, {
          appId,
          count: versions.length,
          versions,
        });
      },
    },
    {
      name: "asc_get_version_details",
      toolset: "versions",
      isWrite: false,
      description:
        "Inspect full details of a specific App Store version including attached build, all localizations, phased release state, and redacted App Review Details (flagging stale stored demo credentials).",
      annotations: {
        title: "Get App Store Version Details",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        versionId: z.string().min(1).describe("App Store Version UUID."),
      },
      async handler(args, ctx) {
        const versionId = String(args.versionId);
        const client = ctx.getClient();
        const doc = await client.get<JsonApiDocument<JsonApiResource>>(
          `/v1/appStoreVersions/${versionId}`,
          {
            include:
              "build,appStoreVersionLocalizations,appStoreReviewDetail,appStoreVersionPhasedRelease",
            "limit[appStoreVersionLocalizations]": 50,
          },
        );
        const v = doc.data;
        if (!v) {
          throw new Error(`App Store version '${versionId}' not found.`);
        }

        const included = doc.included ?? [];
        const localizations = included
          .filter((i) => i.type === "appStoreVersionLocalizations")
          .map((l) => ({
            id: l.id,
            locale: l.attributes?.locale,
            description: l.attributes?.description,
            keywords: l.attributes?.keywords,
            promotionalText: l.attributes?.promotionalText,
            whatsNew: l.attributes?.whatsNew,
            marketingUrl: l.attributes?.marketingUrl,
            supportUrl: l.attributes?.supportUrl,
          }));

        const reviewDetailRaw = included.find((i) => i.type === "appStoreReviewDetails");
        const reviewDetail = reviewDetailRaw
          ? {
              id: reviewDetailRaw.id,
              contactFirstName: reviewDetailRaw.attributes?.contactFirstName,
              contactLastName: reviewDetailRaw.attributes?.contactLastName,
              contactEmail: reviewDetailRaw.attributes?.contactEmail,
              demoAccountRequired: reviewDetailRaw.attributes?.demoAccountRequired,
              hasStoredDemoUsername: Boolean(reviewDetailRaw.attributes?.demoAccountName),
              hasStoredDemoPassword: Boolean(reviewDetailRaw.attributes?.demoAccountPassword),
              staleHiddenCredentialsDetected:
                reviewDetailRaw.attributes?.demoAccountRequired === false &&
                (Boolean(reviewDetailRaw.attributes?.demoAccountName) ||
                  Boolean(reviewDetailRaw.attributes?.demoAccountPassword)),
              notes: reviewDetailRaw.attributes?.notes,
            }
          : null;

        const phasedRaw = included.find((i) => i.type === "appStoreVersionPhasedReleases");
        const buildRaw = included.find((i) => i.type === "builds");

        return okResult(
          `Version ${String(v.attributes?.versionString ?? versionId)} (${String(v.attributes?.platform ?? "")}) — state: ${String(v.attributes?.appVersionState ?? v.attributes?.appStoreState ?? "unknown")}.`,
          {
            id: v.id,
            versionString: v.attributes?.versionString,
            platform: v.attributes?.platform,
            appVersionState: v.attributes?.appVersionState ?? v.attributes?.appStoreState,
            releaseType: v.attributes?.releaseType,
            copyright: v.attributes?.copyright,
            build: buildRaw
              ? {
                  id: buildRaw.id,
                  buildNumber: buildRaw.attributes?.version,
                  processingState: buildRaw.attributes?.processingState,
                  minOsVersion: buildRaw.attributes?.minOsVersion,
                  usesNonExemptEncryption: buildRaw.attributes?.usesNonExemptEncryption,
                  expired: buildRaw.attributes?.expired,
                }
              : null,
            phasedRelease: phasedRaw
              ? {
                  id: phasedRaw.id,
                  phasedReleaseState: phasedRaw.attributes?.phasedReleaseState,
                  currentDayNumber: phasedRaw.attributes?.currentDayNumber,
                  startDate: phasedRaw.attributes?.startDate,
                }
              : null,
            reviewDetail,
            localizations,
          },
        );
      },
    },
  ];
}
