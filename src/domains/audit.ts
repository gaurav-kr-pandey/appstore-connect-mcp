// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { AscTokenManager } from "../auth/jwt.js";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { expandHome } from "../config.js";
import { getSpecSummary } from "../openapi/index.js";
import {
  compareOsVersion,
  type LocaleMetadataInput,
  lintLocaleMetadata,
} from "../policy/linter.js";
import {
  okResult,
  type RegisteredToolSpec,
  resolveAppId,
  resolveTargetAppInfo,
} from "../tools/types.js";
import { fetchAppAvailabilitySummary } from "./pricing.js";

const localeMetadataSchema = z.object({
  locale: z.string().min(2),
  name: z.string().nullable().optional(),
  subtitle: z.string().nullable().optional(),
  keywords: z.string().nullable().optional(),
  promotionalText: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  whatsNew: z.string().nullable().optional(),
  marketingUrl: z.string().nullable().optional(),
  supportUrl: z.string().nullable().optional(),
  privacyPolicyUrl: z.string().nullable().optional(),
});

interface AuditFinding {
  severity: "pass" | "warning" | "action_needed";
  area: string;
  message: string;
}

export function normalizeLocalPack(raw: unknown): LocaleMetadataInput[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => localeMetadataSchema.parse(item));
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.locales)) {
      return obj.locales.map((item) => localeMetadataSchema.parse(item));
    }
    if (obj.locales && typeof obj.locales === "object") {
      return Object.entries(obj.locales as Record<string, Record<string, unknown>>).map(
        ([locale, fields]) =>
          localeMetadataSchema.parse({
            locale,
            name: fields.name,
            subtitle: fields.subtitle,
            keywords: fields.keywords,
            promotionalText: fields.promotionalText ?? fields.promotional_text,
            description: fields.description,
            whatsNew: fields.whatsNew ?? fields.whats_new,
            marketingUrl: fields.marketingUrl ?? fields.marketing_url,
            supportUrl: fields.supportUrl ?? fields.support_url,
            privacyPolicyUrl: fields.privacyPolicyUrl ?? fields.privacy_policy_url,
          }),
      );
    }
    if (typeof obj.locale === "string") {
      return [localeMetadataSchema.parse(obj)];
    }
  }
  throw new Error(
    "Unsupported local metadata JSON shape. Expected an array of locale objects, { locales: [...] }, or { locales: { 'en-US': {...} } }.",
  );
}

export function createAuditTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_doctor",
      toolset: "audit",
      isWrite: false,
      description:
        "Run a safe read-only diagnostic verifying App Store Connect credentials, .p8 file permissions (chmod 600), ES256 JWT signing, live Apple API connectivity, active toolsets, ASC_READ_ONLY state, policy config, and OpenAPI spec version.",
      annotations: {
        title: "Diagnose ASC MCP Configuration & Auth Health",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        skipNetworkCheck: z
          .boolean()
          .optional()
          .describe("Set true to verify local key signing and config without calling Apple's API."),
      },
      async handler(args, ctx) {
        const spec = getSpecSummary();
        const checks: Array<{ name: string; status: "pass" | "warn" | "fail"; detail: string }> =
          [];

        if (!ctx.config.credentials) {
          checks.push({
            name: "credentials",
            status: "fail",
            detail: ctx.config.credentialsError ?? "Credentials not configured.",
          });
        } else {
          checks.push({
            name: "credentials",
            status: "pass",
            detail: `Loaded keyId=${ctx.config.credentials.keyId} (${ctx.config.credentials.privateKeySource}).`,
          });
          if (ctx.config.credentials.keyPermissionsWarning) {
            checks.push({
              name: "key_permissions",
              status: "warn",
              detail: ctx.config.credentials.keyPermissionsWarning,
            });
          } else {
            checks.push({
              name: "key_permissions",
              status: "pass",
              detail: "Private key permissions look safe.",
            });
          }

          try {
            const tm = new AscTokenManager(ctx.config.credentials);
            await tm.verifyKeyCanSign();
            checks.push({
              name: "jwt_es256_signing",
              status: "pass",
              detail: "Successfully signed ES256 JWT with jose WebCrypto.",
            });
          } catch (err) {
            checks.push({
              name: "jwt_es256_signing",
              status: "fail",
              detail: `ES256 signing failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          }

          if (args.skipNetworkCheck !== true) {
            try {
              const client = ctx.getClient();
              const doc = await client.get<JsonApiDocument<JsonApiResource[]>>("/v1/apps", {
                limit: 1,
              });
              const count = Array.isArray(doc.data) ? doc.data.length : 0;
              checks.push({
                name: "apple_api_connectivity",
                status: "pass",
                detail: `Authenticated live against ${ctx.config.baseUrl} (GET /v1/apps?limit=1 returned ${count} item).`,
              });
            } catch (err) {
              checks.push({
                name: "apple_api_connectivity",
                status: "fail",
                detail: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }

        checks.push({
          name: "openapi_spec",
          status: "pass",
          detail: `Bundled Apple ASC OpenAPI v${spec.specVersion} (${spec.operationCount} operations).`,
        });

        checks.push({
          name: "toolsets_config",
          status: ctx.config.toolsetsWarning ? "warn" : "pass",
          detail:
            ctx.config.toolsetsWarning ??
            `Active toolsets (${ctx.config.toolsets.size}): ${Array.from(ctx.config.toolsets).join(", ")}.`,
        });

        checks.push({
          name: "policy_config",
          status: ctx.policyWarning ? "warn" : "pass",
          detail: ctx.policyWarning
            ? ctx.policyWarning
            : ctx.policySourcePath
              ? `Loaded custom policy config from ${ctx.policySourcePath}.`
              : "Using built-in Apple Review Policy defaults (5.2.5, 5.2.1, 2.3.7).",
        });

        checks.push({
          name: "vendor_number",
          status: ctx.config.vendorNumber ? "pass" : "warn",
          detail: ctx.config.vendorNumber
            ? "ASC_VENDOR_NUMBER configured (Sales/Finance reports ready)."
            : "ASC_VENDOR_NUMBER not set (optional; needed only for Sales/Finance report tools).",
        });

        const healthy = !checks.some((c) => c.status === "fail");
        return okResult(
          `ASC MCP Doctor: ${healthy ? "HEALTHY" : "ISSUES FOUND"} (${checks.filter((c) => c.status === "pass").length}/${checks.length} checks passed).`,
          {
            healthy,
            readOnlyMode: ctx.config.readOnly,
            activeToolsets: Array.from(ctx.config.toolsets),
            defaultAppId: ctx.config.defaultAppId ?? ctx.policy.defaultAppId ?? null,
            defaultBundleId: ctx.config.defaultBundleId ?? null,
            checks,
          },
        );
      },
    },
    {
      name: "asc_lint_metadata",
      toolset: "audit",
      isWrite: false,
      description:
        "Lint App Store metadata (inline locales or local JSON file) against Apple Guidelines 5.2.5 (Apple trademarks), 5.2.1 (competitor trademarks), 2.3.7 (no prices/'free'/trials in metadata), field character limits, duplicate keywords, and .asc-policy.json rules. Works offline without Apple credentials.",
      annotations: {
        title: "Lint Storefront Metadata Against Apple Guidelines & ASO Rules",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        locales: z
          .array(localeMetadataSchema)
          .optional()
          .describe("Inline array of locale metadata objects to lint."),
        filePath: z
          .string()
          .optional()
          .describe(
            "Path to a local JSON metadata/locale pack file (alternative to inline locales).",
          ),
      },
      async handler(args, ctx) {
        let items: LocaleMetadataInput[];
        if (args.filePath) {
          const p = expandHome(String(args.filePath));
          if (!existsSync(p)) throw new Error(`Metadata file not found: ${p}`);
          items = normalizeLocalPack(JSON.parse(readFileSync(p, "utf8")));
        } else if (Array.isArray(args.locales) && args.locales.length > 0) {
          items = args.locales as LocaleMetadataInput[];
        } else {
          throw new Error("Provide either 'locales' (non-empty array) or 'filePath'.");
        }

        const result = lintLocaleMetadata(items, ctx.policy);
        return okResult(
          `Policy lint ${result.passed ? "PASSED" : "FAILED"} across ${items.length} locale(s): ${result.errorCount} error(s), ${result.warningCount} warning(s).`,
          {
            localeCount: items.length,
            policySource: ctx.policySourcePath ?? "built-in defaults",
            ...result,
          },
        );
      },
    },
    {
      name: "asc_get_app_audit",
      toolset: "audit",
      isWrite: false,
      description:
        "Run a comprehensive single-call read-only audit of an app's App Store Connect state: App Info, Categories, Age Rating, Versions, attached buildBundles (minimumOsVersion/architectures/symbols), Policy Lint across all live locales, IAP readiness & Family Sharing, Pricing/Territories, Accessibility declarations, Review Submissions, TestFlight hygiene, and stale hidden demo credentials.",
      annotations: {
        title: "Full End-to-End App Store Connect Health Audit",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z
          .string()
          .optional()
          .describe("App Store Connect app ID (defaults to ASC_DEFAULT_APP_ID)."),
        platform: z
          .enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"])
          .optional()
          .describe(
            "Platform to audit (default from policy or auto-detected from latest version).",
          ),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const requestedPlatform =
          (args.platform as string | undefined) ?? ctx.policy.defaultPlatform;
        const client = ctx.getClient();

        // Parallel bounded fetch across core surfaces with graceful partial degradation
        const [
          appRes,
          infosRes,
          versionsRes,
          buildsRes,
          iapsRes,
          subsRes,
          priceRes,
          availRes,
          accRes,
          betaLocRes,
          betaReviewRes,
          betaGroupsRes,
        ] = await Promise.allSettled([
          client.get<JsonApiDocument<JsonApiResource>>(`/v1/apps/${appId}`),
          client.get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/appInfos`, {
            include: "appInfoLocalizations,ageRatingDeclaration,primaryCategory,secondaryCategory",
            "limit[appInfoLocalizations]": 50,
            limit: 10,
          }),
          client.get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/appStoreVersions`, {
            "filter[platform]": requestedPlatform,
            include: "build,appStoreVersionLocalizations,appStoreReviewDetail",
            "limit[appStoreVersionLocalizations]": 50,
            limit: 10,
          }),
          client.get<JsonApiDocument<JsonApiResource[]>>("/v1/builds", {
            "filter[app]": appId,
            "filter[preReleaseVersion.platform]": requestedPlatform,
            include: "preReleaseVersion,buildBetaDetail,buildBundles",
            "limit[buildBundles]": 20,
            sort: "-uploadedDate",
            limit: 5,
          }),
          client.get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/inAppPurchasesV2`, {
            include:
              "inAppPurchaseLocalizations,appStoreReviewScreenshot,iapPriceSchedule,inAppPurchaseAvailability,promotedPurchase",
            "limit[inAppPurchaseLocalizations]": 50,
            limit: 100,
          }),
          client.get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/reviewSubmissions`, {
            include: "items",
            "limit[items]": 50,
            limit: 5,
          }),
          (async () => {
            const sched = await client.get<JsonApiDocument<JsonApiResource>>(
              `/v1/apps/${appId}/appPriceSchedule`,
            );
            const scheduleId = sched.data?.id ?? appId;
            return client.get<JsonApiDocument<JsonApiResource[]>>(
              `/v1/appPriceSchedules/${scheduleId}/manualPrices`,
              {
                include: "appPricePoint,territory",
                limit: 20,
              },
            );
          })(),
          fetchAppAvailabilitySummary(client, appId),
          client.get<JsonApiDocument<JsonApiResource[]>>(
            `/v1/apps/${appId}/accessibilityDeclarations`,
            {
              limit: 20,
            },
          ),
          client.get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/betaAppLocalizations`, {
            limit: 20,
          }),
          client.get<JsonApiDocument<JsonApiResource>>(`/v1/apps/${appId}/betaAppReviewDetail`),
          client.get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/betaGroups`, {
            limit: 20,
          }),
        ]);

        if (appRes.status === "rejected") {
          throw appRes.reason;
        }

        const app = appRes.value.data;
        const findings: AuditFinding[] = [];

        const sectionResults = [
          ["App Info", infosRes],
          ["App Store versions", versionsRes],
          ["Builds", buildsRes],
          ["In-app purchases", iapsRes],
          ["Review submissions", subsRes],
          ["Pricing", priceRes],
          ["Availability", availRes],
          ["Accessibility", accRes],
          ["TestFlight localizations", betaLocRes],
          ["TestFlight review details", betaReviewRes],
          ["TestFlight groups", betaGroupsRes],
        ] as const;
        const unavailableSections = sectionResults
          .filter(([, result]) => result.status === "rejected")
          .map(([section]) => section);
        for (const section of unavailableSections) {
          findings.push({
            severity: "warning",
            area: section,
            message: "Could not read this section from App Store Connect; its state is unverified.",
          });
        }

        // 1. App Info & Localizations (prefer editable/inflight appInfo and scope included localizations)
        const { targetInfo: primaryInfo, localizationsByLocale: infoLocByLocale } =
          infosRes.status === "fulfilled"
            ? resolveTargetAppInfo(infosRes.value, { preferEditable: true })
            : { targetInfo: null, localizationsByLocale: new Map<string, JsonApiResource>() };
        const primaryCat =
          (primaryInfo?.relationships?.primaryCategory?.data as { id?: string } | null | undefined)
            ?.id ?? null;
        const secondaryCat =
          (
            primaryInfo?.relationships?.secondaryCategory?.data as
              | { id?: string }
              | null
              | undefined
          )?.id ?? null;
        if (infosRes.status === "fulfilled" && !secondaryCat) {
          findings.push({
            severity: "warning",
            area: "App Info",
            message:
              "Secondary Category is not set (adding a relevant secondary category expands browse discovery).",
          });
        }

        // 2. Latest Version, Build & Metadata Lint (prefer active inflight version over already-live release)
        const versions =
          versionsRes.status === "fulfilled" && Array.isArray(versionsRes.value.data)
            ? versionsRes.value.data
            : [];
        const verIncluded =
          versionsRes.status === "fulfilled" ? (versionsRes.value.included ?? []) : [];
        const terminalLiveStates = new Set([
          "READY_FOR_SALE",
          "READY_FOR_DISTRIBUTION",
          "REPLACED_WITH_NEW_VERSION",
          "REMOVED_FROM_SALE",
          "DEVELOPER_REMOVED_FROM_SALE",
        ]);
        const latestVersion =
          versions.find((v) => {
            const st = String(v.attributes?.appVersionState ?? v.attributes?.appStoreState ?? "");
            return st !== "" && !terminalLiveStates.has(st);
          }) ?? versions[0];
        const latestVersionState = String(
          latestVersion?.attributes?.appVersionState ??
            latestVersion?.attributes?.appStoreState ??
            "NONE",
        );
        const latestReleaseType = String(latestVersion?.attributes?.releaseType ?? "UNKNOWN");

        if (
          ctx.policy.requireManualReleaseBeforePriceCutover &&
          latestVersion &&
          latestReleaseType !== "MANUAL" &&
          latestVersionState !== "READY_FOR_SALE" &&
          latestVersionState !== "READY_FOR_DISTRIBUTION"
        ) {
          findings.push({
            severity: "action_needed",
            area: "Release Control",
            message: `Inflight version ${String(latestVersion.attributes?.versionString)} has releaseType='${latestReleaseType}' (policy requires MANUAL before price cutover).`,
          });
        }

        if (["REJECTED", "METADATA_REJECTED", "INVALID_BINARY"].includes(latestVersionState)) {
          findings.push({
            severity: "action_needed",
            area: "App Review",
            message: `Version ${String(latestVersion?.attributes?.versionString)} is ${latestVersionState}. Check the reviewer message in App Store Connect; TestFlight readiness does not clear this state.`,
          });
        }

        // Review detail stale credentials check
        const reviewDetailRef = latestVersion?.relationships?.appStoreReviewDetail?.data as
          | { id?: string }
          | null
          | undefined;
        const reviewDetail = reviewDetailRef?.id
          ? verIncluded.find(
              (i) => i.type === "appStoreReviewDetails" && i.id === reviewDetailRef.id,
            )
          : undefined;
        if (
          reviewDetail &&
          reviewDetail.attributes?.demoAccountRequired === false &&
          (Boolean(reviewDetail.attributes?.demoAccountName) ||
            Boolean(reviewDetail.attributes?.demoAccountPassword))
        ) {
          findings.push({
            severity: "warning",
            area: "App Review Detail",
            message:
              "demoAccountRequired is false, but hidden legacy demoAccountName/demoAccountPassword credentials are still stored. Wipe them on the next editable version.",
          });
        }

        // Collect all live locales & lint against Apple Guidelines
        const verLocRefs =
          (latestVersion?.relationships?.appStoreVersionLocalizations?.data as
            | Array<{ id: string }>
            | undefined) ?? [];
        const verLocIds = new Set(verLocRefs.map((r) => r.id));
        const liveLocales: LocaleMetadataInput[] = verIncluded
          .filter((i) => i.type === "appStoreVersionLocalizations" && verLocIds.has(i.id))
          .map((vl) => {
            const locale = String(vl.attributes?.locale ?? "unknown");
            const il = infoLocByLocale.get(locale);
            return {
              locale,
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

        const lintReport = lintLocaleMetadata(liveLocales, ctx.policy);
        for (const f of lintReport.findings) {
          findings.push({
            severity: f.severity === "error" ? "action_needed" : "warning",
            area: `Policy (${f.guideline})`,
            message: `[${f.locale}.${f.field}] ${f.message}`,
          });
        }

        // 3. Builds & buildBundles minimumOsVersion floor check
        const builds =
          buildsRes.status === "fulfilled" && Array.isArray(buildsRes.value.data)
            ? buildsRes.value.data
            : [];
        const buildInc = buildsRes.status === "fulfilled" ? (buildsRes.value.included ?? []) : [];
        const latestBuild = builds[0];
        let latestBuildMinOs: string | null = null;
        if (latestBuild) {
          const bbRefs =
            (latestBuild.relationships?.buildBundles?.data as Array<{ id: string }> | undefined) ??
            [];
          const firstBb = bbRefs[0]?.id
            ? buildInc.find((i) => i.type === "buildBundles" && i.id === bbRefs[0]?.id)
            : undefined;
          latestBuildMinOs =
            (latestBuild.attributes?.minOsVersion as string | undefined) ??
            (firstBb?.attributes?.minimumOsVersion as string | undefined) ??
            null;

          if (
            latestBuild.attributes?.usesNonExemptEncryption === null ||
            latestBuild.attributes?.usesNonExemptEncryption === undefined
          ) {
            findings.push({
              severity: "action_needed",
              area: "Export Compliance",
              message: `Latest build ${String(latestBuild.attributes?.version)} has unresolved usesNonExemptEncryption (may stall in MISSING_EXPORT_COMPLIANCE). Set ITSAppUsesNonExemptEncryption in Info.plist.`,
            });
          }
          if (
            ctx.policy.minOsVersionFloor &&
            latestBuildMinOs &&
            compareOsVersion(latestBuildMinOs, ctx.policy.minOsVersionFloor) > 0
          ) {
            findings.push({
              severity: "action_needed",
              area: "Build Compatibility",
              message: `Latest build ${String(latestBuild.attributes?.version)} requires OS ${latestBuildMinOs}, exceeding policy minOsVersionFloor ${ctx.policy.minOsVersionFloor} (silently locks out older OS buyers!).`,
            });
          }
        }

        // 4. IAP Readiness & Promoted IAP Checks
        const iaps =
          iapsRes.status === "fulfilled" && Array.isArray(iapsRes.value.data)
            ? iapsRes.value.data
            : [];
        const iapInc = iapsRes.status === "fulfilled" ? (iapsRes.value.included ?? []) : [];
        for (const iap of iaps) {
          const st = String(iap.attributes?.state ?? "");
          if (st === "MISSING_METADATA") {
            findings.push({
              severity: "action_needed",
              area: "In-App Purchases",
              message: `IAP '${String(iap.attributes?.name)}' (${String(iap.attributes?.productId)}) is in MISSING_METADATA. Run asc_diagnose_iap_readiness(iapId='${iap.id}').`,
            });
          }
          const promoRef = iap.relationships?.promotedPurchase?.data as
            | { id?: string }
            | null
            | undefined;
          if (promoRef?.id) {
            const promo = iapInc.find(
              (i) => i.type === "promotedPurchases" && i.id === promoRef.id,
            );
            if (promo?.attributes?.state === "MISSING_METADATA") {
              findings.push({
                severity: "warning",
                area: "Promoted IAPs",
                message: `IAP '${String(iap.attributes?.name)}' has an incomplete draft promotedPurchase (MISSING_METADATA).`,
              });
            }
          }
        }

        // 5. TestFlight Hygiene
        const placeholders = new Set(
          ctx.policy.placeholderBetaDescriptions.map((p) => p.toLowerCase()),
        );
        const betaLocs =
          betaLocRes.status === "fulfilled" && Array.isArray(betaLocRes.value.data)
            ? betaLocRes.value.data
            : [];
        for (const bl of betaLocs) {
          const desc = String(bl.attributes?.description ?? "").trim();
          if (desc === "" || placeholders.has(desc.toLowerCase())) {
            findings.push({
              severity: "warning",
              area: "TestFlight",
              message: `Beta App Description (${String(bl.attributes?.locale)}) is blank or placeholder ('${desc || "(empty)"}').`,
            });
          }
          if (!bl.attributes?.privacyPolicyUrl || !bl.attributes?.marketingUrl) {
            findings.push({
              severity: "warning",
              area: "TestFlight",
              message: `Beta App Localization (${String(bl.attributes?.locale)}) is missing Marketing URL or Privacy Policy URL.`,
            });
          }
        }
        const betaReview =
          betaReviewRes.status === "fulfilled" ? betaReviewRes.value.data : undefined;
        if (
          betaReview &&
          betaReview.attributes?.demoAccountRequired === false &&
          (Boolean(betaReview.attributes?.demoAccountName) ||
            Boolean(betaReview.attributes?.demoAccountPassword))
        ) {
          findings.push({
            severity: "warning",
            area: "TestFlight",
            message:
              "Beta App Review Detail has demoAccountRequired=false but still stores legacy demo credentials.",
          });
        }

        // 6. Accessibility & Portal-only reminders
        const accDecls =
          accRes.status === "fulfilled" && Array.isArray(accRes.value.data)
            ? accRes.value.data
            : [];
        if (accRes.status === "fulfilled" && accDecls.length === 0) {
          findings.push({
            severity: "warning",
            area: "Accessibility",
            message:
              "No Accessibility Nutrition Labels declared yet (publishing them improves store trust & discoverability).",
          });
        }

        const submissions =
          subsRes.status === "fulfilled" && Array.isArray(subsRes.value.data)
            ? subsRes.value.data
            : [];
        const latestSub = submissions[0];

        const availCount =
          availRes.status === "fulfilled" ? (availRes.value?.availableTerritoryCount ?? 0) : null;

        const priceSummary =
          priceRes.status === "fulfilled" && Array.isArray(priceRes.value.data)
            ? priceRes.value.data.slice(0, 5).map((r) => {
                const ppRef = r.relationships?.appPricePoint?.data as
                  | { id?: string }
                  | null
                  | undefined;
                const pp = (priceRes.value.included ?? []).find(
                  (i) => i.type === "appPricePoints" && i.id === ppRef?.id,
                );
                return {
                  startDate: r.attributes?.startDate ?? null,
                  customerPrice: pp?.attributes?.customerPrice ?? null,
                };
              })
            : [];

        const betaGroups =
          betaGroupsRes.status === "fulfilled" && Array.isArray(betaGroupsRes.value.data)
            ? betaGroupsRes.value.data.map((g) => ({
                id: g.id,
                name: g.attributes?.name,
                isInternalGroup: g.attributes?.isInternalGroup,
                hasAccessToAllBuilds: g.attributes?.hasAccessToAllBuilds,
              }))
            : [];

        const actionCount = findings.filter((f) => f.severity === "action_needed").length;
        const warnCount = findings.filter((f) => f.severity === "warning").length;

        return okResult(
          `App Store Connect Audit for '${String(app?.attributes?.name ?? appId)}' (${String(app?.attributes?.bundleId ?? "")}): ${actionCount} action(s) needed, ${warnCount} warning(s).${unavailableSections.length ? ` Partial audit: ${unavailableSections.length} section(s) unavailable.` : ""}`,
          {
            app: {
              id: app?.id ?? appId,
              name: app?.attributes?.name,
              bundleId: app?.attributes?.bundleId,
              primaryLocale: app?.attributes?.primaryLocale,
              contentRightsDeclaration: app?.attributes?.contentRightsDeclaration,
              primaryCategory: primaryCat,
              secondaryCategory: secondaryCat,
            },
            latestVersion: latestVersion
              ? {
                  id: latestVersion.id,
                  versionString: latestVersion.attributes?.versionString,
                  platform: latestVersion.attributes?.platform,
                  state: latestVersionState,
                  releaseType: latestReleaseType,
                  localeCount: liveLocales.length,
                }
              : null,
            latestBuild: latestBuild
              ? {
                  id: latestBuild.id,
                  buildNumber: latestBuild.attributes?.version,
                  processingState: latestBuild.attributes?.processingState,
                  minOsVersion: latestBuildMinOs,
                  usesNonExemptEncryption: latestBuild.attributes?.usesNonExemptEncryption,
                  expired: latestBuild.attributes?.expired,
                }
              : null,
            latestReviewSubmission: latestSub
              ? {
                  id: latestSub.id,
                  state: latestSub.attributes?.state,
                  submittedDate: latestSub.attributes?.submittedDate ?? null,
                  portalUrl: `https://appstoreconnect.apple.com/apps/${appId}/distribution/reviewsubmissions/details/${latestSub.id}`,
                }
              : null,
            pricingAndAvailability: {
              manualPrices: priceSummary,
              availableTerritoryCount: availCount,
            },
            inAppPurchases: iaps.map((i) => ({
              id: i.id,
              name: i.attributes?.name,
              productId: i.attributes?.productId,
              state: i.attributes?.state,
              familySharable: i.attributes?.familySharable ?? false,
            })),
            unavailableSections,
            accessibilityDeclarationCount: accRes.status === "fulfilled" ? accDecls.length : null,
            testFlightGroups: betaGroups,
            policyLintSummary: {
              passed: lintReport.passed,
              errorCount: lintReport.errorCount,
              warningCount: lintReport.warningCount,
            },
            findings,
            portalOnlyManualChecks: [
              {
                surface: "App Privacy Publish State",
                reason:
                  "Apple has no public API for App Privacy Nutrition Labels; verify the Privacy Policy URL is Published (not stuck in 'Edited' draft).",
                url: `https://appstoreconnect.apple.com/apps/${appId}/distribution/privacy`,
              },
              {
                surface: "Agreements, Tax & Banking",
                reason: "Verify Paid Apps Agreement is Active before selling Paid Apps or IAPs.",
                url: "https://appstoreconnect.apple.com/business",
              },
            ],
          },
        );
      },
    },
    {
      name: "asc_diff_local_metadata",
      toolset: "audit",
      isWrite: false,
      description:
        "Compare a local repository metadata/locale JSON file against live App Store Connect version & appInfo localizations without making any changes.",
      annotations: {
        title: "Diff Local Metadata File Against Live App Store Connect",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        filePath: z.string().min(1).describe("Path to local metadata/locale pack JSON file."),
        appId: z.string().optional().describe("App Store Connect app ID."),
        versionId: z.string().min(1).describe("Target App Store Version UUID to compare against."),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const versionId = String(args.versionId);
        const filePath = expandHome(String(args.filePath));
        if (!existsSync(filePath)) throw new Error(`Local metadata file not found: ${filePath}`);

        const localItems = normalizeLocalPack(JSON.parse(readFileSync(filePath, "utf8")));
        const client = ctx.getClient();

        const [verLocDoc, appInfosDoc] = await Promise.all([
          client.get<JsonApiDocument<JsonApiResource[]>>(
            `/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations`,
            { limit: 50 },
          ),
          client.get<JsonApiDocument<JsonApiResource[]>>(`/v1/apps/${appId}/appInfos`, {
            include: "appInfoLocalizations",
            "limit[appInfoLocalizations]": 50,
            limit: 5,
          }),
        ]);

        const liveVerByLoc = new Map<string, Record<string, unknown>>();
        for (const vl of Array.isArray(verLocDoc.data) ? verLocDoc.data : []) {
          if (typeof vl.attributes?.locale === "string") {
            liveVerByLoc.set(vl.attributes.locale, vl.attributes);
          }
        }
        const { localizationsByLocale: scopedInfoLocs } = resolveTargetAppInfo(appInfosDoc, {
          preferEditable: true,
        });
        const liveInfoByLoc = new Map<string, Record<string, unknown>>();
        for (const [locale, inc] of scopedInfoLocs.entries()) {
          if (inc.attributes) {
            liveInfoByLoc.set(locale, inc.attributes);
          }
        }

        const diffs: Array<{
          locale: string;
          status: "new_locale" | "modified" | "unchanged";
          changedFields: Array<{ field: string; live: unknown; local: unknown }>;
        }> = [];

        const fields = [
          "name",
          "subtitle",
          "privacyPolicyUrl",
          "keywords",
          "promotionalText",
          "description",
          "whatsNew",
          "marketingUrl",
          "supportUrl",
        ] as const;

        for (const item of localItems) {
          const liveVer = liveVerByLoc.get(item.locale);
          const liveInfo = liveInfoByLoc.get(item.locale);
          if (!liveVer && !liveInfo) {
            diffs.push({ locale: item.locale, status: "new_locale", changedFields: [] });
            continue;
          }
          const changedFields: Array<{ field: string; live: unknown; local: unknown }> = [];
          for (const field of fields) {
            if (item[field] === undefined) continue;
            const liveVal =
              field === "name" || field === "subtitle" || field === "privacyPolicyUrl"
                ? (liveInfo?.[field] ?? null)
                : (liveVer?.[field] ?? null);
            if ((liveVal ?? "") !== (item[field] ?? "")) {
              changedFields.push({ field, live: liveVal, local: item[field] });
            }
          }
          diffs.push({
            locale: item.locale,
            status: changedFields.length > 0 ? "modified" : "unchanged",
            changedFields,
          });
        }

        const lint = lintLocaleMetadata(localItems, ctx.policy);
        return okResult(
          `Diffed ${localItems.length} local locale(s) against live version ${versionId}: ${diffs.filter((d) => d.status !== "unchanged").length} with changes, policy lint ${lint.passed ? "PASSED" : "FAILED"}.`,
          { appId, versionId, filePath, diffs, policyLint: lint },
        );
      },
    },
  ];
}
