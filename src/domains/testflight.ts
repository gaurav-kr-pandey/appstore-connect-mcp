// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { BuildNotFoundError } from "../client/errors.js";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { okResult, type RegisteredToolSpec, resolveAppId } from "../tools/types.js";

function summarizeBuild(
  build: JsonApiResource,
  included: JsonApiResource[],
): Record<string, unknown> {
  const preRelRef = build.relationships?.preReleaseVersion?.data as
    | { id?: string }
    | null
    | undefined;
  const preRel = preRelRef?.id
    ? included.find((i) => i.type === "preReleaseVersions" && i.id === preRelRef.id)
    : undefined;

  const betaDetailRef = build.relationships?.buildBetaDetail?.data as
    | { id?: string }
    | null
    | undefined;
  const betaDetail = betaDetailRef?.id
    ? included.find((i) => i.type === "buildBetaDetails" && i.id === betaDetailRef.id)
    : undefined;

  const bundleRefs =
    (build.relationships?.buildBundles?.data as Array<{ id: string }> | undefined) ?? [];
  const bundleIds = new Set(bundleRefs.map((b) => b.id));
  const buildBundles = included
    .filter((i) => i.type === "buildBundles" && bundleIds.has(i.id))
    .map((bb) => ({
      id: bb.id,
      bundleId: bb.attributes?.bundleId,
      bundleType: bb.attributes?.bundleType,
      minimumOsVersion: bb.attributes?.minimumOsVersion,
      supportedArchitectures: bb.attributes?.supportedArchitectures,
      includesSymbols: bb.attributes?.includesSymbols,
      sdkBuild: bb.attributes?.sdkBuild,
    }));

  return {
    id: build.id,
    marketingVersion: preRel?.attributes?.version ?? null,
    platform: preRel?.attributes?.platform ?? null,
    buildNumber: build.attributes?.version,
    processingState: build.attributes?.processingState,
    uploadedDate: build.attributes?.uploadedDate,
    expirationDate: build.attributes?.expirationDate,
    expired: build.attributes?.expired,
    minOsVersion: build.attributes?.minOsVersion ?? buildBundles[0]?.minimumOsVersion ?? null,
    usesNonExemptEncryption: build.attributes?.usesNonExemptEncryption,
    internalBuildState: betaDetail?.attributes?.internalBuildState ?? null,
    externalBuildState: betaDetail?.attributes?.externalBuildState ?? null,
    buildBundles,
  };
}

export function createTestFlightReadTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_list_builds",
      toolset: "testflight",
      isWrite: false,
      description:
        "List uploaded builds for an app with marketing version, build number, processingState, export compliance, TestFlight internal/external states, and buildBundles (minimumOsVersion, architectures, symbols).",
      annotations: {
        title: "List App Builds and Build Bundles",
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
          .describe(
            "Optional platform filter (disambiguates multi-platform apps sharing an appId).",
          ),
        version: z
          .string()
          .optional()
          .describe("Optional marketing version filter (e.g. '1.0.2')."),
        buildNumber: z
          .string()
          .optional()
          .describe("Optional build number filter (e.g. '1000.0.32')."),
        processingState: z
          .enum(["PROCESSING", "FAILED", "INVALID", "VALID"])
          .optional()
          .describe("Optional processingState filter."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Max builds to return (default 10)."),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const client = ctx.getClient();
        const doc = await client.get<JsonApiDocument<JsonApiResource[]>>("/v1/builds", {
          "filter[app]": appId,
          "filter[preReleaseVersion.platform]": args.platform as string | undefined,
          "filter[preReleaseVersion.version]": args.version as string | undefined,
          "filter[version]": args.buildNumber as string | undefined,
          "filter[processingState]": args.processingState as string | undefined,
          include: "preReleaseVersion,buildBetaDetail,buildBundles",
          "limit[buildBundles]": 20,
          sort: "-uploadedDate",
          limit: (args.limit as number | undefined) ?? 10,
        });

        const included = doc.included ?? [];
        const builds = (Array.isArray(doc.data) ? doc.data : []).map((b) =>
          summarizeBuild(b, included),
        );

        return okResult(`Found ${builds.length} build(s) for app ${appId}.`, {
          appId,
          count: builds.length,
          builds,
        });
      },
    },
    {
      name: "asc_wait_for_build",
      toolset: "testflight",
      isWrite: false,
      description:
        "Poll App Store Connect until a newly uploaded build finishes processing (VALID) or reaches a terminal error (INVALID/FAILED). Retries initial Apple indexing lag (BuildNotFoundError) and emits MCP progress notifications.",
      annotations: {
        title: "Wait for Apple Build Processing",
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
          .describe(
            "Optional platform filter (recommended for multi-platform apps sharing an appId).",
          ),
        version: z.string().min(1).describe("Marketing version string (e.g. '1.0.2')."),
        buildNumber: z
          .string()
          .min(1)
          .describe("Exact CFBundleVersion build number (e.g. '1000.0.32')."),
        timeoutSeconds: z
          .number()
          .int()
          .min(5)
          .max(1800)
          .optional()
          .describe("Max wait duration in seconds (default 600)."),
        intervalSeconds: z
          .number()
          .int()
          .min(2)
          .max(60)
          .optional()
          .describe("Poll interval in seconds (default 15)."),
      },
      async handler(args, ctx, progress) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const version = String(args.version);
        const buildNumber = String(args.buildNumber);
        const timeoutMs = ((args.timeoutSeconds as number | undefined) ?? 600) * 1000;
        const intervalMs = ((args.intervalSeconds as number | undefined) ?? 15) * 1000;
        const deadline = Date.now() + timeoutMs;
        const client = ctx.getClient();

        let attempt = 0;
        const maxPolls = Math.max(1, Math.ceil(timeoutMs / intervalMs));

        while (true) {
          attempt += 1;
          const doc = await client.get<JsonApiDocument<JsonApiResource[]>>("/v1/builds", {
            "filter[app]": appId,
            "filter[preReleaseVersion.platform]": args.platform as string | undefined,
            "filter[preReleaseVersion.version]": version,
            "filter[version]": buildNumber,
            include: "preReleaseVersion,buildBetaDetail,buildBundles",
            "limit[buildBundles]": 20,
            limit: 5,
          });

          const matches = Array.isArray(doc.data) ? doc.data : [];
          if (matches.length > 1) {
            throw new Error(
              `Ambiguous build match: Apple returned ${matches.length} builds for version=${version} build=${buildNumber}.`,
            );
          }

          if (matches.length === 1 && matches[0]) {
            const summary = summarizeBuild(matches[0], doc.included ?? []);
            const state = String(summary.processingState ?? "UNKNOWN");
            await progress.report(
              attempt,
              maxPolls,
              `Build ${version} (${buildNumber}) state: ${state}`,
            );

            if (state === "VALID") {
              return okResult(
                `Build ${version} (${buildNumber}) is VALID and ready (export compliance usesNonExemptEncryption=${String(summary.usesNonExemptEncryption)}).`,
                { status: "VALID", polls: attempt, build: summary },
              );
            }
            if (state === "INVALID" || state === "FAILED") {
              throw new Error(
                `Build ${version} (${buildNumber}) entered terminal state '${state}'. Check build upload errors or Apple delivery email.`,
              );
            }
          } else {
            await progress.report(
              attempt,
              maxPolls,
              `Waiting for Apple to index build ${version} (${buildNumber})...`,
            );
          }

          if (Date.now() + intervalMs > deadline) {
            if (matches.length === 0) {
              throw new BuildNotFoundError(
                `Timed out waiting for Apple to index build ${version} (${buildNumber}) after ${attempt} poll(s).`,
              );
            }
            throw new Error(
              `Timed out waiting for build ${version} (${buildNumber}) to reach VALID after ${attempt} poll(s).`,
            );
          }

          await new Promise((r) => setTimeout(r, intervalMs));
        }
      },
    },
    {
      name: "asc_get_testflight_config",
      toolset: "testflight",
      isWrite: false,
      description:
        "Inspect TestFlight settings for an app: Beta App Localizations (catching placeholder descriptions or blank URLs), redacted Beta App Review Detail, and Beta Groups.",
      annotations: {
        title: "Get TestFlight Configuration",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const client = ctx.getClient();

        const [locDoc, reviewDoc, groupsDoc] = await Promise.all([
          client.get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/betaAppLocalizations`, {
            limit: 50,
          }),
          client.get<JsonApiDocument<JsonApiResource>>(`/v1/apps/${appId}/betaAppReviewDetail`),
          client.get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/betaGroups`, {
            limit: 50,
          }),
        ]);

        const placeholders = new Set(
          ctx.policy.placeholderBetaDescriptions.map((p) => p.toLowerCase()),
        );

        const localizations = (Array.isArray(locDoc.data) ? locDoc.data : []).map((l) => {
          const desc = String(l.attributes?.description ?? "").trim();
          return {
            id: l.id,
            locale: l.attributes?.locale,
            description: desc || null,
            isPlaceholderDescription: desc !== "" && placeholders.has(desc.toLowerCase()),
            feedbackEmail: l.attributes?.feedbackEmail ?? null,
            marketingUrl: l.attributes?.marketingUrl ?? null,
            privacyPolicyUrl: l.attributes?.privacyPolicyUrl ?? null,
          };
        });

        const rd = reviewDoc.data;
        const betaReviewDetail = rd
          ? {
              id: rd.id,
              contactFirstName: rd.attributes?.contactFirstName,
              contactLastName: rd.attributes?.contactLastName,
              contactEmail: rd.attributes?.contactEmail,
              demoAccountRequired: rd.attributes?.demoAccountRequired,
              hasStoredDemoUsername: Boolean(rd.attributes?.demoAccountName),
              hasStoredDemoPassword: Boolean(rd.attributes?.demoAccountPassword),
              notes: rd.attributes?.notes,
            }
          : null;

        const betaGroups = (Array.isArray(groupsDoc.data) ? groupsDoc.data : []).map((g) => ({
          id: g.id,
          name: g.attributes?.name,
          isInternalGroup: g.attributes?.isInternalGroup,
          hasAccessToAllBuilds: g.attributes?.hasAccessToAllBuilds,
          feedbackEnabled: g.attributes?.feedbackEnabled,
          publicLinkEnabled: g.attributes?.publicLinkEnabled,
          publicLink: g.attributes?.publicLink ?? null,
        }));

        return okResult(
          `TestFlight config for app ${appId}: ${localizations.length} localization(s), ${betaGroups.length} group(s).`,
          { appId, localizations, betaReviewDetail, betaGroups },
        );
      },
    },
    {
      name: "asc_get_encryption_declarations",
      toolset: "testflight",
      isWrite: false,
      description:
        "Inspect Export Compliance / App Encryption Declarations for an app to diagnose MISSING_EXPORT_COMPLIANCE holds.",
      annotations: {
        title: "Get App Encryption Declarations",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const client = ctx.getClient();
        const doc = await client.get<JsonApiDocument<JsonApiResource[]>>(
          "/v1/appEncryptionDeclarations",
          { "filter[app]": appId, limit: 50 },
        );
        const declarations = (Array.isArray(doc.data) ? doc.data : []).map((d) => ({
          id: d.id,
          usesEncryption: d.attributes?.usesEncryption,
          exempt: d.attributes?.exempt,
          containsProprietaryCryptography: d.attributes?.containsProprietaryCryptography,
          containsThirdPartyCryptography: d.attributes?.containsThirdPartyCryptography,
          appEncryptionDeclarationState: d.attributes?.appEncryptionDeclarationState,
          platform: d.attributes?.platform,
        }));
        return okResult(
          `Found ${declarations.length} export compliance declaration(s) for app ${appId}.`,
          { appId, count: declarations.length, declarations },
        );
      },
    },
    {
      name: "asc_get_build_diagnostics",
      toolset: "testflight",
      isWrite: false,
      description:
        "Inspect Apple diagnostic signatures (HANGS, LAUNCHES, DISK_WRITES) reported for a specific build, ordered by impact weight with Apple diagnostic insights.",
      annotations: {
        title: "Get Build Diagnostic Signatures (Hangs, Launches, Disk Writes)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        buildId: z.string().min(1).describe("Build UUID (from asc_list_builds)."),
        diagnosticType: z
          .enum(["DISK_WRITES", "HANGS", "LAUNCHES"])
          .optional()
          .describe("Optional diagnostic category filter."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Max diagnostic signatures to return (default 25)."),
      },
      async handler(args, ctx) {
        const buildId = String(args.buildId);
        const client = ctx.getClient();
        const doc = await client.get<JsonApiDocument<JsonApiResource[]>>(
          `/v1/builds/${buildId}/diagnosticSignatures`,
          {
            "filter[diagnosticType]": args.diagnosticType as string | undefined,
            limit: (args.limit as number | undefined) ?? 25,
          },
        );
        const signatures = (Array.isArray(doc.data) ? doc.data : []).map((s) => ({
          id: s.id,
          diagnosticType: s.attributes?.diagnosticType ?? null,
          signature: s.attributes?.signature ?? null,
          weight: s.attributes?.weight ?? null,
          insight: s.attributes?.insight ?? null,
        }));
        return okResult(
          `Found ${signatures.length} diagnostic signature(s) for build '${buildId}'.`,
          { buildId, count: signatures.length, signatures },
        );
      },
    },
  ];
}
