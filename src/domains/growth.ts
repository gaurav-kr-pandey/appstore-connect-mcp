// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { JsonApiDocument, JsonApiResource } from "../client/http.js";
import { wrapUntrustedExternalContent } from "../security/redactor.js";
import { okResult, type RegisteredToolSpec, resolveAppId } from "../tools/types.js";

export function parseTsvReport(tsv: string, previewRows = 40, fullReport = false) {
  const lines = tsv.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    return { headers: [], totalRows: 0, previewCount: 0, truncated: false, rows: [], summary: {} };
  }
  const headers = (lines[0] ?? "").split("\t");
  const dataLines = lines.slice(1);
  const limit = fullReport ? dataLines.length : Math.min(previewRows, dataLines.length);

  let totalUnits = 0;
  let totalProceeds = 0;
  const unitsIdx = headers.findIndex((h) => /^units$/i.test(h.trim()));
  const proceedsIdx = headers.findIndex((h) => /developer\s+proceeds/i.test(h.trim()));

  for (const line of dataLines) {
    const cols = line.split("\t");
    if (unitsIdx >= 0) totalUnits += Number.parseInt(cols[unitsIdx] ?? "0", 10) || 0;
    if (proceedsIdx >= 0) totalProceeds += Number.parseFloat(cols[proceedsIdx] ?? "0") || 0;
  }

  const rows = dataLines.slice(0, limit).map((line) => {
    const cols = line.split("\t");
    const row: Record<string, string> = {};
    headers.forEach((h, i) => {
      row[h] = cols[i] ?? "";
    });
    return row;
  });

  return {
    headers,
    totalRows: dataLines.length,
    previewCount: rows.length,
    truncated: rows.length < dataLines.length,
    summary: {
      totalUnits: unitsIdx >= 0 ? totalUnits : undefined,
      totalDeveloperProceeds: proceedsIdx >= 0 ? Number(totalProceeds.toFixed(2)) : undefined,
    },
    rows,
  };
}

export function createGrowthReadTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_list_customer_reviews",
      toolset: "growth",
      isWrite: false,
      description:
        "List customer reviews for an app (paginated, filterable by rating/territory). All review titles/bodies are wrapped in untrusted-UGC prompt-injection isolation boundaries.",
      annotations: {
        title: "List App Store Customer Reviews (Prompt-Injection Isolated)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        rating: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe("Optional star rating filter (1-5)."),
        territory: z
          .string()
          .optional()
          .describe("Optional 3-letter Apple territory filter (e.g. 'USA')."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Max reviews to return (default 25)."),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const client = ctx.getClient();
        const doc = await client.get<JsonApiDocument<JsonApiResource[]>>(
          `/v1/apps/${appId}/customerReviews`,
          {
            "filter[rating]": args.rating as number | undefined,
            "filter[territory]": (args.territory as string | undefined)?.toUpperCase(),
            sort: "-createdDate",
            limit: (args.limit as number | undefined) ?? 25,
          },
        );

        const rawItems = (Array.isArray(doc.data) ? doc.data : []).map((r) => ({
          id: r.id,
          rating: r.attributes?.rating,
          title: r.attributes?.title ?? null,
          body: r.attributes?.body ?? null,
          reviewerNickname: r.attributes?.reviewerNickname ?? null,
          territory: r.attributes?.territory ?? null,
          createdDate: r.attributes?.createdDate ?? null,
        }));

        const wrapped = wrapUntrustedExternalContent("app_store_customer_reviews", rawItems);
        return okResult(
          `Fetched ${rawItems.length} customer review(s) for app ${appId} (wrapped in untrusted external content envelope).`,
          { appId, ...wrapped },
        );
      },
    },
    {
      name: "asc_get_sales_report",
      toolset: "growth",
      isWrite: false,
      description:
        "Download and decompress Apple's gzipped TSV Sales & Trends report (/v1/salesReports) using ASC_VENDOR_NUMBER (returns summary totals + first 40 rows by default).",
      annotations: {
        title: "Download Sales & Trends Report (Gzipped TSV)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        vendorNumber: z
          .string()
          .optional()
          .describe("Numeric Apple Vendor Number (optional if ASC_VENDOR_NUMBER env var is set)."),
        reportDate: z
          .string()
          .min(4)
          .describe("Report date: YYYY-MM-DD (DAILY/WEEKLY), YYYY-MM (MONTHLY), or YYYY (YEARLY)."),
        frequency: z
          .enum(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"])
          .default("DAILY")
          .describe("Report frequency."),
        reportType: z
          .enum([
            "SALES",
            "PRE_ORDER",
            "NEWSSTAND",
            "SUBSCRIPTION",
            "SUBSCRIPTION_EVENT",
            "SUBSCRIBER",
            "SUBSCRIPTION_OFFER_CODE_REDEMPTION",
            "INSTALLS",
          ])
          .default("SALES")
          .describe("Report type."),
        reportSubType: z
          .enum([
            "SUMMARY",
            "DETAILED",
            "SUMMARY_INSTALL_TYPE",
            "SUMMARY_TERRITORY",
            "SUMMARY_CHANNEL",
          ])
          .default("SUMMARY")
          .describe("Report subtype."),
        fullReport: z
          .boolean()
          .optional()
          .describe("Set true to return all rows instead of the 40-row default preview."),
      },
      async handler(args, ctx) {
        const vendorNumber =
          (args.vendorNumber as string | undefined)?.trim() || ctx.config.vendorNumber;
        if (!vendorNumber) {
          throw new Error(
            "Missing Apple Vendor Number. Pass 'vendorNumber' or set ASC_VENDOR_NUMBER (find it at App Store Connect -> Payments and Financial Reports next to your team name — note: this is NOT ASC_ISSUER_ID).",
          );
        }
        const client = ctx.getClient();
        const report = await client.getGzippedReport("/v1/salesReports", {
          "filter[vendorNumber]": vendorNumber,
          "filter[reportType]": String(args.reportType ?? "SALES"),
          "filter[reportSubType]": String(args.reportSubType ?? "SUMMARY"),
          "filter[frequency]": String(args.frequency ?? "DAILY"),
          "filter[reportDate]": String(args.reportDate),
        });
        const parsed = parseTsvReport(report.tsv, 40, args.fullReport === true);
        return okResult(
          `Sales report (${String(args.reportDate)}, ${String(args.frequency ?? "DAILY")}): ${parsed.totalRows} row(s)${parsed.truncated ? ` (showing first ${parsed.previewCount}; pass fullReport=true for all)` : ""}.`,
          { vendorNumber, reportDate: args.reportDate, wasGzipped: report.wasGzipped, ...parsed },
        );
      },
    },
    {
      name: "asc_get_finance_report",
      toolset: "growth",
      isWrite: false,
      description:
        "Download and decompress Apple's gzipped TSV Finance report (/v1/financeReports) using ASC_VENDOR_NUMBER (40-row default preview).",
      annotations: {
        title: "Download Finance Report (Gzipped TSV)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        vendorNumber: z
          .string()
          .optional()
          .describe("Numeric Apple Vendor Number (defaults to ASC_VENDOR_NUMBER)."),
        reportDate: z
          .string()
          .regex(/^\d{4}-\d{2}$/, "Expected fiscal month YYYY-MM.")
          .describe("Fiscal month (YYYY-MM)."),
        regionCode: z.string().default("ZZ").describe("Region code ('ZZ' for all regions)."),
        reportType: z
          .enum(["FINANCIAL", "FINANCE_DETAIL"])
          .default("FINANCIAL")
          .describe("Finance report type."),
        fullReport: z.boolean().optional().describe("Set true to return all rows."),
      },
      async handler(args, ctx) {
        const vendorNumber =
          (args.vendorNumber as string | undefined)?.trim() || ctx.config.vendorNumber;
        if (!vendorNumber) {
          throw new Error(
            "Missing Apple Vendor Number. Pass 'vendorNumber' or set ASC_VENDOR_NUMBER.",
          );
        }
        const client = ctx.getClient();
        const report = await client.getGzippedReport("/v1/financeReports", {
          "filter[vendorNumber]": vendorNumber,
          "filter[regionCode]": String(args.regionCode ?? "ZZ"),
          "filter[reportDate]": String(args.reportDate),
          "filter[reportType]": String(args.reportType ?? "FINANCIAL"),
        });
        const parsed = parseTsvReport(report.tsv, 40, args.fullReport === true);
        return okResult(
          `Finance report (${String(args.reportDate)}, region=${String(args.regionCode ?? "ZZ")}): ${parsed.totalRows} row(s).`,
          { vendorNumber, reportDate: args.reportDate, wasGzipped: report.wasGzipped, ...parsed },
        );
      },
    },
    {
      name: "asc_get_analytics_summary",
      toolset: "growth",
      isWrite: false,
      description:
        "Inspect existing App Store Analytics Report Requests and available reports (engagement, commerce, app usage, performance) for an app.",
      annotations: {
        title: "List App Store Analytics Report Requests",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z.string().optional().describe("App Store Connect app ID."),
        reportId: z
          .string()
          .optional()
          .describe("Optional analyticsReport ID to list available report instances."),
        granularity: z
          .enum(["DAILY", "WEEKLY", "MONTHLY"])
          .optional()
          .describe("Optional granularity filter when reportId is provided."),
        instanceId: z
          .string()
          .optional()
          .describe(
            "Optional analyticsReportInstance ID to list (and optionally download) TSV segments.",
          ),
        downloadSampleSegment: z
          .boolean()
          .optional()
          .describe(
            "Set true with instanceId to download and parse a 40-row preview of the first TSV segment.",
          ),
      },
      async handler(args, ctx) {
        const appId = await resolveAppId(args.appId as string | undefined, ctx);
        const client = ctx.getClient();

        const instanceId = (args.instanceId as string | undefined)?.trim();
        if (instanceId) {
          const segDoc = await client.get<JsonApiDocument<JsonApiResource[]>>(
            `/v1/analyticsReportInstances/${instanceId}/segments`,
            { limit: 20 },
          );
          const segments = (Array.isArray(segDoc.data) ? segDoc.data : []).map((s) => ({
            id: s.id,
            checksum: s.attributes?.checksum ?? null,
            sizeInBytes: s.attributes?.sizeInBytes ?? null,
            url: (s.attributes?.url as string | undefined) ?? null,
          }));
          let samplePreview: ReturnType<typeof parseTsvReport> | null = null;
          if (args.downloadSampleSegment === true && segments[0]?.url) {
            const rawTsv = await client.downloadSignedUrlText(segments[0].url);
            samplePreview = parseTsvReport(rawTsv, 40, false);
          }
          return okResult(
            `Found ${segments.length} segment(s) for analytics report instance '${instanceId}'${samplePreview ? ` (downloaded ${samplePreview.totalRows} TSV row(s))` : ""}.`,
            { appId, instanceId, count: segments.length, segments, samplePreview },
          );
        }

        const reportId = (args.reportId as string | undefined)?.trim();
        if (reportId) {
          const instDoc = await client.get<JsonApiDocument<JsonApiResource[]>>(
            `/v1/analyticsReports/${reportId}/instances`,
            {
              "filter[granularity]": args.granularity as string | undefined,
              limit: 20,
            },
          );
          const instances = (Array.isArray(instDoc.data) ? instDoc.data : []).map((inst) => ({
            id: inst.id,
            granularity: inst.attributes?.granularity ?? null,
            processingDate: inst.attributes?.processingDate ?? null,
          }));
          return okResult(
            `Found ${instances.length} report instance(s) for analytics report '${reportId}'.`,
            { appId, reportId, count: instances.length, instances },
          );
        }

        const doc = await client.get<JsonApiDocument<JsonApiResource[]>>(
          `/v1/apps/${appId}/analyticsReportRequests`,
          { include: "reports", limit: 50 },
        );
        const requests = (Array.isArray(doc.data) ? doc.data : []).map((r) => ({
          id: r.id,
          accessType: r.attributes?.accessType,
          stoppedDueToInactivity: r.attributes?.stoppedDueToInactivity,
        }));
        const reports = (doc.included ?? [])
          .filter((i) => i.type === "analyticsReports")
          .map((rep) => ({
            id: rep.id,
            name: rep.attributes?.name,
            category: rep.attributes?.category,
          }));
        return okResult(
          `Found ${requests.length} analytics report request(s) and ${reports.length} report definition(s) for app ${appId}.`,
          { appId, requests, reports },
        );
      },
    },
    {
      name: "asc_list_accessibility_declarations",
      toolset: "growth",
      isWrite: false,
      description:
        "List Accessibility Nutrition Label declarations (Dark Interface, Sufficient Contrast, Reduced Motion, VoiceOver, etc.) for an app.",
      annotations: {
        title: "List Accessibility Declarations",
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
          `/v1/apps/${appId}/accessibilityDeclarations`,
          { limit: 50 },
        );
        const declarations = (Array.isArray(doc.data) ? doc.data : []).map((d) => ({
          id: d.id,
          ...(d.attributes ?? {}),
        }));
        return okResult(
          `Found ${declarations.length} accessibility declaration(s) for app ${appId}.`,
          { appId, count: declarations.length, declarations },
        );
      },
    },
    {
      name: "asc_list_nominations",
      toolset: "growth",
      isWrite: false,
      description:
        "List App Store Featuring Nominations (editorial spotlight submissions) for your account or a specific app.",
      annotations: {
        title: "List App Store Featuring Nominations",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        appId: z
          .string()
          .optional()
          .describe("Optional App Store Connect app ID to filter nominations by related app."),
        state: z
          .enum(["DRAFT", "SUBMITTED", "ARCHIVED"])
          .optional()
          .describe("Optional nomination state filter (defaults to all states)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Max nominations to return (default 25)."),
      },
      async handler(args, ctx) {
        const client = ctx.getClient();
        const relatedAppId = (args.appId as string | undefined)?.trim() || undefined;
        const limit = (args.limit as number | undefined) ?? 25;
        const explicitState = args.state as "DRAFT" | "SUBMITTED" | "ARCHIVED" | undefined;
        // Apple's GET /v1/nominations requires a single state value per request ("Expect one of DRAFT,SUBMITTED,ARCHIVED").
        const statesToQuery = explicitState
          ? [explicitState]
          : (["DRAFT", "SUBMITTED", "ARCHIVED"] as const);

        const responses = await Promise.allSettled(
          statesToQuery.map((st) =>
            client.get<JsonApiDocument<JsonApiResource[]>>("/v1/nominations", {
              "filter[state]": st,
              "filter[relatedApps]": relatedAppId,
              limit,
            }),
          ),
        );

        const byId = new Map<string, JsonApiResource>();
        let firstError: unknown = null;
        let succeeded = 0;
        for (const res of responses) {
          if (res.status === "fulfilled") {
            succeeded += 1;
            for (const n of Array.isArray(res.value.data) ? res.value.data : []) {
              if (!byId.has(n.id)) byId.set(n.id, n);
            }
          } else if (!firstError) {
            firstError = res.reason;
          }
        }
        if (succeeded === 0 && firstError) {
          throw firstError;
        }

        const nominations = Array.from(byId.values())
          .slice(0, limit)
          .map((n) => ({
            id: n.id,
            name: n.attributes?.name,
            type: n.attributes?.type,
            state: n.attributes?.state,
            publishStartDate: n.attributes?.publishStartDate ?? null,
            publishEndDate: n.attributes?.publishEndDate ?? null,
          }));
        return okResult(`Found ${nominations.length} featuring nomination(s).`, {
          count: nominations.length,
          statesQueried: [...statesToQuery],
          nominations,
        });
      },
    },
  ];
}
