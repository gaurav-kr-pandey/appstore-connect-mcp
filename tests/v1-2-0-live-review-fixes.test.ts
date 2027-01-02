// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AscTokenManager } from "../src/auth/jwt.js";
import { AscHttpClient, type JsonApiDocument } from "../src/client/http.js";
import { loadConfig } from "../src/config.js";
import { DEFAULT_POLICY_CONFIG } from "../src/policy/config.js";
import { WriteAuditLogger } from "../src/security/write-gate.js";
import { collectAllToolSpecs } from "../src/server.js";
import type { ToolContext } from "../src/tools/types.js";

const noopProgress = {
  async report() {},
};

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const TEST_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makePng(width: number, height: number, colorType = 2): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "ascii");
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8; // bit depth
  ihdr[17] = colorType; // 2 = RGB opaque, 6 = RGBA
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdr, iend]);
}

function makeCtx(
  handler: (
    method: string,
    url: URL,
    body?: unknown,
  ) => { status?: number; body?: JsonApiDocument<unknown> | Record<string, unknown> },
): {
  ctx: ToolContext;
  requests: Array<{ method: string; path: string; search: URLSearchParams; body?: unknown }>;
} {
  const dir = mkdtempSync(join(tmpdir(), "asc-v120-"));
  tempDirs.push(dir);
  const requests: Array<{ method: string; path: string; search: URLSearchParams; body?: unknown }> =
    [];
  const tm = new AscTokenManager({
    issuerId: "11111111-1111-1111-1111-111111111111",
    keyId: "TESTKEY123",
    privateKeyPem: TEST_PEM,
    privateKeySource: "env",
  });
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    let parsedBody: unknown;
    if (typeof init?.body === "string" && init.body) {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = init.body;
      }
    }
    requests.push({ method, path: url.pathname, search: url.searchParams, body: parsedBody });
    if (method === "PUT") {
      return new Response("", { status: 200 });
    }
    const res = handler(method, url, parsedBody);
    const status = res.status ?? 200;
    return new Response(status === 204 ? null : JSON.stringify(res.body ?? {}), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  const client = new AscHttpClient(tm, {
    baseUrl: "https://api.appstoreconnect.apple.com",
    readOnly: false,
    fetchImpl,
    sleepImpl: async () => {},
  });
  const config = loadConfig({
    ASC_DEFAULT_APP_ID: "1234567890",
    ASC_TOOLSETS: "all",
    ASC_MAX_REQUESTS_PER_MINUTE: "120",
  });
  const ctx: ToolContext = {
    config,
    policy: DEFAULT_POLICY_CONFIG,
    auditLogger: new WriteAuditLogger(join(dir, "audit.jsonl")),
    getClient: () => client,
  };
  return { ctx, requests };
}

function getTool(name: string) {
  const spec = collectAllToolSpecs().find((t) => t.name === name);
  if (!spec) throw new Error(`Missing tool ${name}`);
  return spec;
}

describe("v1.2.0 Live-API bugfixes and growth/IAP tools", () => {
  it("asc_list_nominations queries single valid states in parallel and deduplicates", async () => {
    const { ctx, requests } = makeCtx((_m, url) => {
      const st = url.searchParams.get("filter[state]");
      if (st === "SUBMITTED") {
        return {
          body: {
            data: [
              {
                type: "nominations",
                id: "nom-1",
                attributes: { name: "Launch", state: "SUBMITTED" },
              },
            ],
          },
        };
      }
      return { body: { data: [] } };
    });
    const res = await getTool("asc_list_nominations").handler(
      { appId: "1234567890" },
      ctx,
      noopProgress,
    );
    expect(res.structuredContent?.count).toBe(1);
    expect(
      requests
        .filter((r) => r.path === "/v1/nominations")
        .map((r) => r.search.get("filter[state]"))
        .sort(),
    ).toEqual(["ARCHIVED", "DRAFT", "SUBMITTED"]);

    // Explicit state only issues 1 call
    const resSingle = await getTool("asc_list_nominations").handler(
      { appId: "1234567890", state: "SUBMITTED" },
      ctx,
      noopProgress,
    );
    expect(resSingle.structuredContent?.count).toBe(1);
  });

  it("asc_get_aso_catalog resolves primaryLocale and passes required filter[locale] to searchKeywords", async () => {
    const { ctx, requests } = makeCtx((_m, url) => {
      if (url.pathname === "/v1/apps/1234567890") {
        return {
          body: {
            data: { type: "apps", id: "1234567890", attributes: { primaryLocale: "en-US" } },
          },
        };
      }
      if (url.pathname === "/v1/apps/1234567890/searchKeywords") {
        return { body: { data: [{ type: "appKeywords", id: "screencast" }] } };
      }
      return { body: { data: [] } };
    });
    const res = await getTool("asc_get_aso_catalog").handler(
      { appId: "1234567890", platform: "MAC_OS" },
      ctx,
      noopProgress,
    );
    expect(res.structuredContent?.locale).toBe("en-US");
    expect(res.structuredContent?.searchKeywords).toEqual(["screencast"]);
    const kwReq = requests.find((r) => r.path.endsWith("/searchKeywords"));
    expect(kwReq?.search.get("filter[locale]")).toBe("en-US");
    expect(kwReq?.search.get("filter[platform]")).toBe("MAC_OS");
  });

  it("asc_list_review_submissions hydrates missing item target IDs via /v1/reviewSubmissions/{id}/items", async () => {
    const { ctx } = makeCtx((_m, url) => {
      if (url.pathname === "/v1/apps/1234567890/reviewSubmissions") {
        return {
          body: {
            data: [
              {
                type: "reviewSubmissions",
                id: "sub-1",
                attributes: { platform: "MAC_OS", state: "COMPLETE" },
                relationships: {
                  appStoreVersionForReview: { data: { type: "appStoreVersions", id: "ver-103" } },
                  items: { data: [{ type: "reviewSubmissionItems", id: "item-1" }] },
                },
              },
            ],
            included: [
              { type: "reviewSubmissionItems", id: "item-1", attributes: { state: "APPROVED" } },
            ],
          },
        };
      }
      if (url.pathname === "/v1/reviewSubmissions/sub-1/items") {
        return {
          body: {
            data: [
              {
                type: "reviewSubmissionItems",
                id: "item-1",
                attributes: { state: "APPROVED" },
                relationships: {
                  appStoreVersion: { data: { type: "appStoreVersions", id: "ver-103" } },
                },
              },
            ],
          },
        };
      }
      return { body: { data: [] } };
    });

    const res = await getTool("asc_list_review_submissions").handler(
      { appId: "1234567890" },
      ctx,
      noopProgress,
    );
    const subs = res.structuredContent?.submissions as Array<{
      appStoreVersionForReviewId: string;
      items: Array<{ appStoreVersionId: string }>;
    }>;
    expect(subs[0]?.appStoreVersionForReviewId).toBe("ver-103");
    expect(subs[0]?.items[0]?.appStoreVersionId).toBe("ver-103");
  });

  it("normalizes quoted bracket keys in buildQueryString and supports queryString on asc_api_get", async () => {
    const { ctx, requests } = makeCtx(() => ({ body: { data: [] } }));
    await getTool("asc_api_get").handler(
      {
        path: "/v1/apps/1234567890/searchKeywords",
        query: { '"filter[locale]"': "en-US" },
        queryString: "filter[platform]=MAC_OS&limit=10",
      },
      ctx,
      noopProgress,
    );
    const req = requests[0];
    expect(req?.search.get("filter[locale]")).toBe("en-US");
    expect(req?.search.get("filter[platform]")).toBe("MAC_OS");
    expect(req?.search.get("limit")).toBe("10");
  });

  it("asc_get_asset_specs deep-filters structured Apple Asset Library ref data and maps DESKTOP -> MAC_PROFILE", async () => {
    const { ctx } = makeCtx(() => ({
      body: {
        data: [
          {
            type: "appAssetLibraryRefData",
            id: "1",
            attributes: {
              features: [
                {
                  featureId: "APP_STORE_VERSIONS",
                  placementPolicies: [
                    {
                      placementType: "APP_SCREENSHOT",
                      groupLimits: [
                        {
                          groupIds: ["MAC_PROFILE", "IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE"],
                          maxCount: 10,
                        },
                      ],
                    },
                    {
                      placementType: "APP_PREVIEW",
                      groupLimits: [{ groupIds: ["MAC_PROFILE"], maxCount: 3 }],
                    },
                  ],
                },
              ],
              groups: [
                { groupId: "MAC_PROFILE", resolutions: [{ width: 2880, height: 1800 }] },
                {
                  groupId: "IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE",
                  resolutions: [{ width: 1320, height: 2868 }],
                },
              ],
            },
          },
        ],
      },
    }));

    const res = await getTool("asc_get_asset_specs").handler(
      { placementType: "DESKTOP" },
      ctx,
      noopProgress,
    );
    expect(res.structuredContent?.deviceGroup).toBe("MAC_PROFILE");
    const ref = (
      (res.structuredContent?.referenceData ?? []) as Array<{
        attributes: { groups?: Array<{ groupId: string }> };
      }>
    )[0];
    expect(ref?.attributes.groups?.map((g) => g.groupId)).toEqual(["MAC_PROFILE"]);

    const resCombo = await getTool("asc_get_asset_specs").handler(
      { placementType: "APP_SCREENSHOT", deviceGroup: "MAC" },
      ctx,
      noopProgress,
    );
    const refCombo = (
      (resCombo.structuredContent?.referenceData ?? []) as Array<{
        attributes: { features?: Array<{ placementPolicies: Array<{ placementType: string }> }> };
      }>
    )[0];
    expect(
      refCombo?.attributes.features?.[0]?.placementPolicies.map((p) => p.placementType),
    ).toEqual(["APP_SCREENSHOT"]);
  });

  it("asc_sync_iap_localizations, asc_upload_iap_promotional_image, asc_reorder_promoted_iaps, asc_create_analytics_report_request, and asc_update_app_info(filePath) work end-to-end", async () => {
    const dir = mkdtempSync(join(tmpdir(), "asc-v120-assets-"));
    tempDirs.push(dir);
    const okCard = join(dir, "card-1024.png");
    const badCard = join(dir, "card-bad.png");
    const alphaCard = join(dir, "card-alpha.png");
    writeFileSync(okCard, makePng(1024, 1024, 2));
    writeFileSync(badCard, makePng(512, 512, 2));
    writeFileSync(alphaCard, makePng(1024, 1024, 6));

    const localePack = join(dir, "locales.json");
    writeFileSync(
      localePack,
      JSON.stringify({
        locales: {
          "en-US": { name: "ClipCraft Studio", subtitle: "4K Capture & Trim" },
          "de-DE": { name: "ClipCraft Studio", subtitle: "4K Aufnahme & Schnitt" },
        },
      }),
    );

    let promoImgPolls = 0;
    const { ctx } = makeCtx((method, url) => {
      if (url.pathname === "/v2/inAppPurchases/iap-1/inAppPurchaseLocalizations") {
        return {
          body: {
            data: [
              {
                type: "inAppPurchaseLocalizations",
                id: "il-en",
                attributes: { locale: "en-US", name: "Old", description: "Old desc" },
              },
            ],
          },
        };
      }
      if (url.pathname === "/v2/inAppPurchases/iap-1") {
        return {
          body: {
            data: { type: "inAppPurchases", id: "iap-1", attributes: { state: "APPROVED" } },
            included: [],
          },
        };
      }
      if (method === "POST" && url.pathname === "/v1/inAppPurchaseImages") {
        return {
          body: {
            data: {
              type: "inAppPurchaseImages",
              id: "img-1",
              attributes: {
                uploadOperations: [
                  {
                    method: "PUT",
                    url: "https://upload.example.com/chunk",
                    offset: 0,
                    length: makePng(1024, 1024, 2).length,
                  },
                ],
              },
            },
          },
        };
      }
      if (method === "GET" && url.pathname === "/v1/inAppPurchaseImages/img-1") {
        promoImgPolls += 1;
        return {
          body: {
            data: {
              type: "inAppPurchaseImages",
              id: "img-1",
              attributes: { state: promoImgPolls >= 1 ? "UPLOAD_COMPLETE" : "AWAITING_UPLOAD" },
            },
          },
        };
      }
      if (url.pathname === "/v1/apps/1234567890/analyticsReportRequests") {
        return { body: { data: [] } };
      }
      if (method === "POST" && url.pathname === "/v1/analyticsReportRequests") {
        return {
          body: {
            data: {
              type: "analyticsReportRequests",
              id: "arr-1",
              attributes: { accessType: "ONGOING", stoppedDueToInactivity: false },
            },
          },
        };
      }
      if (url.pathname === "/v1/apps/1234567890/appInfos") {
        return {
          body: {
            data: [
              {
                type: "appInfos",
                id: "ai-1",
                attributes: { appStoreState: "PREPARE_FOR_SUBMISSION" },
              },
            ],
            included: [
              {
                type: "appInfoLocalizations",
                id: "ail-en",
                attributes: { locale: "en-US", name: "ClipCraft Studio" },
              },
            ],
          },
        };
      }
      return { body: { data: { type: "ok", id: "ok-1", attributes: {} } } };
    });

    // 1. Batch IAP localizations (dryRun + live)
    const syncDry = await getTool("asc_sync_iap_localizations").handler(
      {
        iapId: "iap-1",
        localizations: [
          {
            locale: "en-US",
            name: "30-day Trial",
            description: "Try every feature free for 30 days.",
          },
          {
            locale: "es-MX",
            name: "Prueba de 30 días",
            description: "Prueba todas las funciones gratis.",
          },
        ],
        dryRun: true,
      },
      ctx,
      noopProgress,
    );
    expect(syncDry.structuredContent?.dryRun).toBe(true);
    const syncLive = await getTool("asc_sync_iap_localizations").handler(
      {
        iapId: "iap-1",
        localizations: [
          {
            locale: "en-US",
            name: "30-day Trial",
            description: "Try every feature free for 30 days.",
          },
          {
            locale: "es-MX",
            name: "Prueba de 30 días",
            description: "Prueba todas las funciones gratis.",
          },
        ],
        confirm: true,
        reason: "Sync IAP localizations",
      },
      ctx,
      noopProgress,
    );
    expect(syncLive.structuredContent?.created).toEqual(["es-MX"]);
    expect(syncLive.structuredContent?.updated).toEqual(["en-US"]);

    // 2. Promoted IAP 1024x1024 image validation + upload
    await expect(
      getTool("asc_upload_iap_promotional_image").handler(
        { iapId: "iap-1", filePath: badCard, dryRun: true },
        ctx,
        noopProgress,
      ),
    ).rejects.toThrow(/1024x1024/);
    await expect(
      getTool("asc_upload_iap_promotional_image").handler(
        { iapId: "iap-1", filePath: alphaCard, dryRun: true },
        ctx,
        noopProgress,
      ),
    ).rejects.toThrow(/alpha/);
    const imgUp = await getTool("asc_upload_iap_promotional_image").handler(
      { iapId: "iap-1", filePath: okCard, confirm: true, reason: "Upload 1024x1024 card" },
      ctx,
      noopProgress,
    );
    expect(imgUp.structuredContent?.state).toBe("UPLOAD_COMPLETE");

    // 3. Reorder promoted IAPs
    const reordered = await getTool("asc_reorder_promoted_iaps").handler(
      {
        appId: "1234567890",
        orderedPromotedPurchaseIds: ["pp-1", "pp-2"],
        confirm: true,
        reason: "Pin trial first",
      },
      ctx,
      noopProgress,
    );
    expect(reordered.structuredContent?.orderedPromotedPurchaseIds).toEqual(["pp-1", "pp-2"]);

    // 4. Bootstrap ONGOING analytics report request
    const analytics = await getTool("asc_create_analytics_report_request").handler(
      {
        appId: "1234567890",
        accessType: "ONGOING",
        confirm: true,
        reason: "Enable launch analytics",
      },
      ctx,
      noopProgress,
    );
    expect(analytics.structuredContent?.id).toBe("arr-1");

    // 5. asc_update_app_info(filePath)
    const appInfoSync = await getTool("asc_update_app_info").handler(
      { appId: "1234567890", filePath: localePack, dryRun: true },
      ctx,
      noopProgress,
    );
    expect(((appInfoSync.structuredContent?.operations ?? []) as unknown[]).length).toBe(2);
  });

  it("covers dryRun, idempotent, lock, and error branches across new v1.2.0 tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "asc-v120-edge-"));
    tempDirs.push(dir);
    const okCard = join(dir, "card.png");
    writeFileSync(okCard, makePng(1024, 1024, 2));

    // 1. asc_create_analytics_report_request already active ONGOING + dryRun ONE_TIME_SNAPSHOT
    const { ctx: c1 } = makeCtx((_m, url) => {
      if (url.pathname.endsWith("/analyticsReportRequests")) {
        return {
          body: {
            data: [
              {
                type: "analyticsReportRequests",
                id: "arr-existing",
                attributes: { accessType: "ONGOING", stoppedDueToInactivity: false },
              },
            ],
          },
        };
      }
      return { body: { data: [] } };
    });
    const existingAnalytics = await getTool("asc_create_analytics_report_request").handler(
      { appId: "1234567890", accessType: "ONGOING", confirm: true, reason: "Idempotent check" },
      c1,
      noopProgress,
    );
    expect(existingAnalytics.structuredContent?.alreadyActive).toBe(true);
    const snapDry = await getTool("asc_create_analytics_report_request").handler(
      { appId: "1234567890", accessType: "ONE_TIME_SNAPSHOT", dryRun: true },
      c1,
      noopProgress,
    );
    expect(snapDry.structuredContent?.dryRun).toBe(true);

    // 2. asc_sync_iap_localizations unchanged + failure isolation, asc_reorder_promoted_iaps dryRun, asc_upload_iap_promotional_image locked + dryRun + FAILED
    const { ctx: c2 } = makeCtx((method, url) => {
      if (url.pathname === "/v2/inAppPurchases/iap-locked") {
        return {
          body: {
            data: { type: "inAppPurchases", id: "iap-locked", attributes: { state: "IN_REVIEW" } },
          },
        };
      }
      if (url.pathname === "/v2/inAppPurchases/iap-fail") {
        return {
          body: {
            data: { type: "inAppPurchases", id: "iap-fail", attributes: { state: "APPROVED" } },
            included: [],
          },
        };
      }
      if (method === "POST" && url.pathname === "/v1/inAppPurchaseImages") {
        return {
          body: {
            data: {
              type: "inAppPurchaseImages",
              id: "img-fail",
              attributes: {
                uploadOperations: [
                  {
                    method: "PUT",
                    url: "https://upload.example.com/c",
                    offset: 0,
                    length: makePng(1024, 1024, 2).length,
                  },
                ],
              },
            },
          },
        };
      }
      if (method === "GET" && url.pathname === "/v1/inAppPurchaseImages/img-fail") {
        return {
          body: {
            data: { type: "inAppPurchaseImages", id: "img-fail", attributes: { state: "FAILED" } },
          },
        };
      }
      if (url.pathname === "/v2/inAppPurchases/iap-sync/inAppPurchaseLocalizations") {
        return {
          body: {
            data: [
              {
                type: "inAppPurchaseLocalizations",
                id: "l1",
                attributes: { locale: "en-US", name: "Same", description: "Same desc" },
              },
            ],
          },
        };
      }
      if (method === "POST" && url.pathname === "/v1/inAppPurchaseLocalizations") {
        return { status: 409, body: { errors: [{ code: "STATE_ERROR", title: "Locked" }] } };
      }
      if (url.pathname === "/v1/nominations") {
        return { status: 500, body: { errors: [{ code: "SERVER_ERROR", title: "Boom" }] } };
      }
      if (url.pathname === "/v1/appAssetLibraryRefData") {
        return {
          body: {
            data: {
              type: "appAssetLibraryRefData",
              id: "1",
              attributes: {
                features: [
                  {
                    featureId: "APP_STORE_VERSIONS",
                    placementPolicies: [
                      {
                        placementType: "APP_SCREENSHOT",
                        groupLimits: [
                          { groupIds: ["VISION_PRO_PROFILE", "TV_PROFILE"], maxCount: 10 },
                        ],
                      },
                    ],
                  },
                ],
                groups: [{ groupId: "VISION_PRO_PROFILE" }, { groupId: "TV_PROFILE" }],
              },
            },
          },
        };
      }
      return { body: { data: {} } };
    });

    const syncEdge = await getTool("asc_sync_iap_localizations").handler(
      {
        iapId: "iap-sync",
        localizations: [
          { locale: "en-US", name: "Same", description: "Same desc" },
          { locale: "fr-FR", name: "New", description: "New desc" },
        ],
        confirm: true,
        reason: "Test unchanged and failure isolation",
      },
      c2,
      noopProgress,
    );
    expect(syncEdge.structuredContent?.unchanged).toEqual(["en-US"]);
    expect(((syncEdge.structuredContent?.failed ?? []) as unknown[]).length).toBe(1);

    const reorderDry = await getTool("asc_reorder_promoted_iaps").handler(
      { appId: "1234567890", orderedPromotedPurchaseIds: ["p1"], dryRun: true },
      c2,
      noopProgress,
    );
    expect(reorderDry.structuredContent?.dryRun).toBe(true);

    await expect(
      getTool("asc_upload_iap_promotional_image").handler(
        { iapId: "iap-locked", filePath: okCard, dryRun: true },
        c2,
        noopProgress,
      ),
    ).rejects.toThrow(/IN_REVIEW/);

    const imgDry = await getTool("asc_upload_iap_promotional_image").handler(
      { iapId: "iap-fail", filePath: okCard, dryRun: true },
      c2,
      noopProgress,
    );
    expect(imgDry.structuredContent?.dryRun).toBe(true);

    await expect(
      getTool("asc_upload_iap_promotional_image").handler(
        { iapId: "iap-fail", filePath: okCard, confirm: true, reason: "Test failed state" },
        c2,
        noopProgress,
      ),
    ).rejects.toThrow(/FAILED/);

    await expect(
      getTool("asc_list_nominations").handler({ appId: "1234567890" }, c2, noopProgress),
    ).rejects.toThrow();

    const specVision = await getTool("asc_get_asset_specs").handler(
      { deviceGroup: "VISIONOS" },
      c2,
      noopProgress,
    );
    expect(specVision.structuredContent?.deviceGroup).toBe("VISION_PRO_PROFILE");
    const specTv = await getTool("asc_get_asset_specs").handler(
      { placementType: "TVOS" },
      c2,
      noopProgress,
    );
    expect(specTv.structuredContent?.deviceGroup).toBe("TV_PROFILE");
  });

  it("deep-filters OpenAPI v4.6.1 AppAssetLibraryRefDatum (placementProfileGroups, placementTypes, imageSpecs, videoSpecs, displayClasses)", async () => {
    const { ctx } = makeCtx(() => ({
      body: {
        data: [
          {
            type: "appAssetLibraryRefData",
            id: "ref-v461",
            attributes: {
              features: [
                {
                  featureId: "APP_STORE_VERSIONS",
                  placementPolicies: [
                    {
                      placementType: "APP_SCREENSHOT",
                      groupLimits: [{ groupIds: ["MAC_PROFILE", "IPHONE_PROFILE"], maxCount: 10 }],
                    },
                  ],
                },
              ],
              placementProfileGroups: [
                {
                  placementProfileGroupId: "MAC_PROFILE",
                  platform: "MAC_OS",
                  displayClassId: "MAC_DISPLAY",
                },
                {
                  placementProfileGroupId: "IPHONE_PROFILE",
                  platform: "IOS",
                  displayClassId: "IPHONE_DISPLAY",
                },
              ],
              placementTypes: [
                {
                  placementTypeId: "APP_SCREENSHOT",
                  specMappings: [
                    { placementGroupId: "MAC_PROFILE", specs: ["MAC_IMG_2880"] },
                    { placementGroupId: "IPHONE_PROFILE", specs: ["IPHONE_IMG_1320"] },
                  ],
                },
              ],
              imageSpecs: [
                { specId: "MAC_IMG_2880", shortName: "Mac 2880x1800" },
                { specId: "IPHONE_IMG_1320", shortName: "iPhone 1320x2868" },
              ],
              videoSpecs: [
                {
                  specId: "MAC_VID_1920",
                  shortName: "Mac Preview",
                  compatiblePlacementTypes: ["APP_PREVIEW"],
                },
              ],
              displayClasses: [
                { displayClassId: "MAC_DISPLAY", deviceFamily: "MAC" },
                { displayClassId: "IPHONE_DISPLAY", deviceFamily: "IPHONE" },
              ],
            },
          },
        ],
      },
    }));

    const res = await getTool("asc_get_asset_specs").handler(
      { placementType: "DESKTOP" },
      ctx,
      noopProgress,
    );
    const attrs = (
      (res.structuredContent?.referenceData ?? []) as Array<{
        attributes: {
          placementProfileGroups?: Array<{ placementProfileGroupId: string }>;
          imageSpecs?: Array<{ specId: string }>;
          displayClasses?: Array<{ displayClassId: string }>;
        };
      }>
    )[0]?.attributes;
    expect(attrs?.placementProfileGroups?.map((g) => g.placementProfileGroupId)).toEqual([
      "MAC_PROFILE",
    ]);
    expect(attrs?.imageSpecs?.map((s) => s.specId)).toEqual(["MAC_IMG_2880"]);
    expect(attrs?.displayClasses?.map((d) => d.displayClassId)).toEqual(["MAC_DISPLAY"]);
  });

  it("supports multi-territory PPP lookup on asc_list_iap_price_points and asc_list_app_price_points plus base-territory validation", async () => {
    const { ctx } = makeCtx((_m, url) => {
      const terr = url.searchParams.get("filter[territory]") ?? "USA";
      const price = terr === "IND" ? "499" : "9.99";
      const type = url.pathname.includes("appPricePoints")
        ? "appPricePoints"
        : "inAppPurchasePricePoints";
      return {
        body: {
          data: [{ type, id: `pp-${terr}-1`, attributes: { customerPrice: price, proceeds: "7" } }],
        },
      };
    });

    const iapMulti = await getTool("asc_list_iap_price_points").handler(
      { iapId: "iap-1", territories: ["USA", "IND"], nearAmount: 10 },
      ctx,
      noopProgress,
    );
    expect(iapMulti.structuredContent?.territories).toEqual(["USA", "IND"]);
    expect(
      (iapMulti.structuredContent?.byTerritory as Record<string, { totalAvailableTiers: number }>)
        ?.IND?.totalAvailableTiers,
    ).toBe(1);

    const appMulti = await getTool("asc_list_app_price_points").handler(
      { appId: "1234567890", territories: ["USA", "IND"], nearAmount: 10 },
      ctx,
      noopProgress,
    );
    expect(appMulti.structuredContent?.territories).toEqual(["USA", "IND"]);

    await expect(
      getTool("asc_update_app_price_schedule").handler(
        {
          appId: "1234567890",
          baseTerritory: "USA",
          manualPrices: [{ pricePointId: "pp-IND-1", territory: "IND" }],
          dryRun: true,
        },
        ctx,
        noopProgress,
      ),
    ).rejects.toThrow(/baseTerritory 'USA'/);

    const appSchedDry = await getTool("asc_update_app_price_schedule").handler(
      {
        appId: "1234567890",
        baseTerritory: "USA",
        manualPrices: [
          { pricePointId: "pp-USA-1", territory: "USA" },
          { pricePointId: "pp-IND-1", territory: "IND" },
        ],
        dryRun: true,
      },
      ctx,
      noopProgress,
    );
    expect(appSchedDry.structuredContent?.territoriesTargeted).toEqual(["USA", "IND"]);
  });

  it("asc_create_and_submit_review auto-resolves numeric inAppPurchaseIds to API 4.4.1 inAppPurchaseVersionIds", async () => {
    const { ctx } = makeCtx((_m, url) => {
      if (url.pathname === "/v2/inAppPurchases/999001") {
        return {
          body: {
            data: {
              type: "inAppPurchases",
              id: "999001",
              relationships: {
                versions: { data: [{ type: "inAppPurchaseVersions", id: "iapv-resolved-1" }] },
              },
            },
            included: [
              {
                type: "inAppPurchaseVersions",
                id: "iapv-resolved-1",
                attributes: { state: "READY_TO_SUBMIT" },
              },
            ],
          },
        };
      }
      if (url.pathname === "/v2/inAppPurchases/999002") {
        return { body: { data: { type: "inAppPurchases", id: "999002" }, included: [] } };
      }
      if (url.pathname === "/v1/appStoreVersions/ver-1") {
        return {
          body: {
            data: {
              type: "appStoreVersions",
              id: "ver-1",
              attributes: {
                platform: "MAC_OS",
                versionString: "1.2.0",
                appVersionState: "PREPARE_FOR_SUBMISSION",
              },
              relationships: { build: { data: { type: "builds", id: "build-1" } } },
            },
            included: [],
          },
        };
      }
      if (url.pathname === "/v1/builds/build-1") {
        return {
          body: {
            data: {
              type: "builds",
              id: "build-1",
              attributes: {
                processingState: "VALID",
                expired: false,
                usesNonExemptEncryption: false,
              },
            },
          },
        };
      }
      return { body: { data: [] } };
    });

    const dry = await getTool("asc_create_and_submit_review").handler(
      {
        appId: "1234567890",
        versionId: "ver-1",
        inAppPurchaseIds: ["999001"],
        dryRun: true,
      },
      ctx,
      noopProgress,
    );
    expect(dry.structuredContent?.inAppPurchaseVersionIds).toEqual(["iapv-resolved-1"]);

    await expect(
      getTool("asc_create_and_submit_review").handler(
        {
          appId: "1234567890",
          versionId: "ver-1",
          inAppPurchaseIds: ["999002"],
          dryRun: true,
        },
        ctx,
        noopProgress,
      ),
    ).rejects.toThrow(/inAppPurchaseVersionId/);
  });
});
