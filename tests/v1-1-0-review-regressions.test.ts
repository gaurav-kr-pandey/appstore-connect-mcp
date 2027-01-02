import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AscTokenManager } from "../src/auth/jwt.js";
import { runAuditLogCli } from "../src/cli/audit-log.js";
import { AscApiError, RedirectBlockedError } from "../src/client/errors.js";
import { AscHttpClient, type JsonApiDocument, type JsonApiResource } from "../src/client/http.js";
import { loadConfig } from "../src/config.js";
import { PolicyConfigSchema } from "../src/policy/config.js";
import { redactSecrets } from "../src/security/redactor.js";
import { createAppStoreConnectServer } from "../src/server.js";
import type { ToolRegistry } from "../src/tools/registry.js";
import {
  defineTool,
  okResult,
  type ProgressReporter,
  type RegisteredToolSpec,
  resolveTargetAppInfo,
} from "../src/tools/types.js";
import { executeUploadOperations } from "../src/upload/chunked-uploader.js";
import { inspectImageFile } from "../src/upload/media-inspector.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "asc-v110-reg-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function makeTokenManager(): AscTokenManager {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return new AscTokenManager({
    issuerId: "00000000-0000-4000-8000-000000000110",
    keyId: "TESTKEY123",
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    privateKeySource: "env",
  });
}

function buildPngHeader(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // opaque RGB
  const len = Buffer.alloc(4);
  len.writeUInt32BE(13, 0);
  return Buffer.concat([
    sig,
    len,
    Buffer.from("IHDR"),
    ihdr,
    Buffer.alloc(4),
    Buffer.alloc(4),
    Buffer.from("IEND"),
    Buffer.alloc(4),
  ]);
}

function buildJpegHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0;
  buf.writeUInt16BE(11, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[22] = 0xff;
  buf[23] = 0xd9;
  return buf;
}

const noopProgress: ProgressReporter = {
  async report() {},
};

function getTool(registry: ToolRegistry, name: string): RegisteredToolSpec {
  const spec = registry.getRegisteredSpecs().find((s) => s.name === name);
  if (!spec) throw new Error(`Tool '${name}' not found`);
  return spec;
}

describe("v1.1.0 End-to-End Review Regression Suite (H-01..H-06, M-01..M-07, L-01..L-04)", () => {
  it("H-01 & H-02: selects editable appInfo over locked live appInfo, scopes included localizations, and sends explicit limit[relation] params", async () => {
    const dir = makeTempDir();
    const seenUrls: string[] = [];
    let failOnLocPatch = false;

    const multiAppInfosDoc: JsonApiDocument<JsonApiResource[]> = {
      data: [
        {
          type: "appInfos",
          id: "info-live",
          attributes: { appStoreState: "READY_FOR_DISTRIBUTION" },
          relationships: {
            primaryCategory: { data: { type: "appCategories", id: "UTILITIES" } },
            appInfoLocalizations: {
              data: [{ type: "appInfoLocalizations", id: "il-live-en" }],
            },
          },
        },
        {
          type: "appInfos",
          id: "info-draft",
          attributes: { appStoreState: "PREPARE_FOR_SUBMISSION" },
          relationships: {
            primaryCategory: { data: { type: "appCategories", id: "PHOTO_AND_VIDEO" } },
            ageRatingDeclaration: { data: { type: "ageRatingDeclarations", id: "age-draft" } },
            appInfoLocalizations: {
              data: [{ type: "appInfoLocalizations", id: "il-draft-en" }],
            },
          },
        },
      ],
      included: [
        {
          type: "appInfoLocalizations",
          id: "il-live-en",
          attributes: { locale: "en-US", name: "Old Live App", subtitle: "Old Subtitle" },
        },
        {
          type: "appInfoLocalizations",
          id: "il-draft-en",
          attributes: { locale: "en-US", name: "Draft Studio", subtitle: "4K Capture" },
        },
      ],
    };

    const resolved = resolveTargetAppInfo(multiAppInfosDoc, { preferEditable: true });
    expect(resolved.targetInfo?.id).toBe("info-draft");
    expect(resolved.localizationsByLocale.get("en-US")?.id).toBe("il-draft-en");

    const patchedPaths: string[] = [];
    const client = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      sleepImpl: async () => {},
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const u = String(input);
        const m = (init?.method ?? "GET").toUpperCase();
        seenUrls.push(`${m} ${u}`);
        if (m === "PATCH") patchedPaths.push(new URL(u).pathname);

        if (m === "PATCH" && u.endsWith("/v1/appInfoLocalizations/il-draft-en") && failOnLocPatch) {
          return new Response(JSON.stringify({ errors: [{ title: "Conflict" }] }), { status: 409 });
        }
        if (u.includes("/appInfos")) {
          return new Response(JSON.stringify(multiAppInfosDoc), { status: 200 });
        }
        if (u.includes("/appAvailabilityV2")) {
          return new Response(
            JSON.stringify({
              data: { type: "appAvailabilities", id: "av-1" },
              included: Array.from({ length: 50 }, (_, i) => ({
                type: "territoryAvailabilities",
                id: `ta-${i}`,
                attributes: { available: true },
              })),
            }),
            { status: 200 },
          );
        }
        if (u.includes("/v2/appAvailabilities/av-1/territoryAvailabilities")) {
          return new Response(
            JSON.stringify({
              data: Array.from({ length: 175 }, (_, i) => ({
                type: "territoryAvailabilities",
                id: `ta-${i}`,
                attributes: { available: true },
              })),
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({
        ASC_TOOLSETS: "all",
        ASC_DEFAULT_APP_ID: "1234567890",
        ASC_AUDIT_LOG_PATH: join(dir, "audit.jsonl"),
      }),
      client,
    });

    // Update app info MUST target info-draft and il-draft-en (NEVER info-live / il-live-en)
    await getTool(registry, "asc_update_app_info").handler(
      {
        primaryCategoryId: "PRODUCTIVITY",
        localizations: [{ locale: "en-US", subtitle: "Updated Draft Subtitle" }],
        confirm: true,
        reason: "Update editable draft appInfo",
      },
      context,
      noopProgress,
    );
    expect(patchedPaths).toEqual([
      "/v1/appInfos/info-draft",
      "/v1/appInfoLocalizations/il-draft-en",
    ]);
    expect(seenUrls.some((u) => u.includes("limit%5BappInfoLocalizations%5D=50"))).toBe(true);

    // Partial failure reports completed ops
    failOnLocPatch = true;
    await expect(
      getTool(registry, "asc_update_app_info").handler(
        {
          primaryCategoryId: "PRODUCTIVITY",
          localizations: [{ locale: "en-US", subtitle: "Trigger step 2 failure" }],
          confirm: true,
          reason: "Test partial op reporting",
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/Completed operations before error: update_categories/);

    // Pricing & availability passes limit[territoryAvailabilities]=200 and counts all 175 territories
    const priceRes = await getTool(registry, "asc_get_pricing_and_availability").handler(
      {},
      context,
      noopProgress,
    );
    expect(
      (priceRes.structuredContent as { availability: { availableTerritoryCount: number } })
        .availability.availableTerritoryCount,
    ).toBe(175);
    expect(seenUrls.some((u) => u.includes("limit%5BterritoryAvailabilities%5D=50"))).toBe(true);
    expect(
      seenUrls.some((u) => u.includes("/v2/appAvailabilities/av-1/territoryAvailabilities")),
    ).toBe(true);
  });

  it("H-03: filters multi-platform builds by preReleaseVersion.platform on upload, list, and wait", async () => {
    const dir = makeTempDir();
    const pkgPath = join(dir, "Universal.pkg");
    writeFileSync(pkgPath, Buffer.from("0123456789ABCDEF"));

    const buildQueries: URLSearchParams[] = [];
    const client = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      sleepImpl: async () => {},
      fetchImpl: (async (input: string | URL) => {
        const u = new URL(String(input));
        if (u.pathname === "/v1/builds") {
          buildQueries.push(u.searchParams);
          const plat = u.searchParams.get("filter[preReleaseVersion.platform]");
          // Simulate existing IOS build 1.0.3 (42), while MAC_OS 1.0.3 (42) does not exist yet
          if (plat === "IOS") {
            return new Response(
              JSON.stringify({
                data: [
                  {
                    type: "builds",
                    id: "ios-b42",
                    attributes: {
                      version: "42",
                      processingState: "VALID",
                      usesNonExemptEncryption: false,
                    },
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: {} }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({
        ASC_TOOLSETS: "all",
        ASC_DEFAULT_APP_ID: "1234567890",
        ASC_AUDIT_LOG_PATH: join(dir, "audit.jsonl"),
      }),
      client,
    });

    // Dry-run upload for MAC_OS 1.0.3 (42) succeeds without colliding with IOS 1.0.3 (42)!
    const dryMac = await getTool(registry, "asc_upload_build").handler(
      {
        filePath: pkgPath,
        platform: "MAC_OS",
        version: "1.0.3",
        buildNumber: "42",
        dryRun: true,
      },
      context,
      noopProgress,
    );
    expect((dryMac.structuredContent as { duplicateFound: boolean }).duplicateFound).toBe(false);
    expect(buildQueries[0]?.get("filter[preReleaseVersion.platform]")).toBe("MAC_OS");

    // asc_wait_for_build with platform="IOS" disambiguates cleanly
    const waited = await getTool(registry, "asc_wait_for_build").handler(
      { platform: "IOS", version: "1.0.3", buildNumber: "42" },
      context,
      noopProgress,
    );
    expect((waited.structuredContent as { status: string }).status).toBe("VALID");
  });

  it("H-04: boots MCP server gracefully when .asc-policy.json is malformed or ASC_TOOLSETS has a typo", async () => {
    const dir = makeTempDir();
    const badPolicyPath = join(dir, ".asc-policy.json");
    writeFileSync(badPolicyPath, "{ invalid json ");

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const config = loadConfig({
      ASC_TOOLSETS: "audit,not_a_toolset",
      ASC_POLICY_CONFIG_PATH: badPolicyPath,
      ASC_AUDIT_LOG_PATH: join(dir, "audit.jsonl"),
    });
    expect(config.toolsets).toEqual(new Set(["audit"]));
    expect(config.toolsetsWarning).toMatch(/not_a_toolset/);

    const app = createAppStoreConnectServer({ config });
    expect(app.context.policyWarning).toMatch(/Invalid policy config/);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "degraded-boot-client", version: "1.0.0" });
    await Promise.all([app.server.connect(serverTransport), mcpClient.connect(clientTransport)]);
    try {
      const policyRes = await mcpClient.readResource({ uri: "asc://policy/guidelines" });
      expect(JSON.stringify(policyRes)).toContain("policyWarning");

      const specRes = await mcpClient.readResource({ uri: "asc://spec/info" });
      expect(JSON.stringify(specRes)).toContain("toolsetsWarning");

      const doctorRes = await mcpClient.callTool({
        name: "asc_doctor",
        arguments: { skipNetworkCheck: true },
      });
      const checks = (
        doctorRes.structuredContent as { checks: Array<{ name: string; status: string }> }
      ).checks;
      expect(checks.find((c) => c.name === "toolsets_config")?.status).toBe("warn");
      expect(checks.find((c) => c.name === "policy_config")?.status).toBe("warn");
    } finally {
      await mcpClient.close();
      await app.server.close();
      warnSpy.mockRestore();
    }
  });

  it("H-05 & M-04: enforces gzip decompression bomb ceiling, HTTPS-only signed redirects, and single 401 forced JWT refresh", async () => {
    const tm = makeTokenManager();
    const getTokenSpy = vi.spyOn(tm, "getToken");

    // 1. Single 401 retry refreshes JWT once and succeeds
    let authCalls = 0;
    const authClient = new AscHttpClient(tm, {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      fetchImpl: (async () => {
        authCalls += 1;
        if (authCalls === 1) {
          return new Response(JSON.stringify({ errors: [{ title: "Clock drift 401" }] }), {
            status: 401,
          });
        }
        return new Response(JSON.stringify({ data: [{ id: "app-1" }] }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const okDoc = await authClient.get<{ data: Array<{ id: string }> }>("/v1/apps");
    expect(okDoc.data[0]?.id).toBe("app-1");
    expect(authCalls).toBe(2);
    expect(getTokenSpy).toHaveBeenNthCalledWith(2, true);

    // Persistent 401 fails after 1 refresh (2 total calls, no infinite loop!)
    let badAuthCalls = 0;
    const badAuthClient = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      fetchImpl: (async () => {
        badAuthCalls += 1;
        return new Response(JSON.stringify({ errors: [{ title: "Revoked key" }] }), {
          status: 401,
        });
      }) as unknown as typeof fetch,
    });
    await expect(badAuthClient.post("/v1/apps", { data: {} })).rejects.toBeInstanceOf(AscApiError);
    expect(badAuthCalls).toBe(2);

    // 2. Bounded gzip decompression blocks oversized payload (> maxReportUncompressedBytes)
    const oversizedGz = gzipSync(Buffer.alloc(4096, 0x41));
    const cappedClient = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: true,
      maxReportUncompressedBytes: 1024, // 1 KiB ceiling
      fetchImpl: (async () =>
        new Response(oversizedGz, { status: 200 })) as unknown as typeof fetch,
    });
    await expect(
      cappedClient.getGzippedReport("/v1/salesReports", { "filter[vendorNumber]": "1" }),
    ).rejects.toThrow(/exceeded safety ceiling/);

    // 3. downloadSignedUrlText follows HTTPS redirect with redirect:'manual', blocks HTTP downgrade
    const redirectClient = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: true,
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        expect(init?.redirect).toBe("manual");
        const u = String(input);
        if (u === "https://reports.apple.example/hop-https") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://cdn.apple.example/final.tsv.gz" },
          });
        }
        if (u === "https://cdn.apple.example/final.tsv.gz") {
          return new Response(gzipSync(Buffer.from("H1\tH2\nA\tB\n")), { status: 200 });
        }
        if (u === "https://reports.apple.example/downgrade-http") {
          return new Response(null, {
            status: 302,
            headers: { location: "http://insecure.example/leak.tsv" },
          });
        }
        return new Response(null, { status: 302 }); // missing Location
      }) as unknown as typeof fetch,
    });

    const tsv = await redirectClient.downloadSignedUrlText(
      "https://reports.apple.example/hop-https",
    );
    expect(tsv).toBe("H1\tH2\nA\tB\n");

    await expect(
      redirectClient.downloadSignedUrlText("https://reports.apple.example/downgrade-http"),
    ).rejects.toThrow(/non-HTTPS destination/);

    await expect(
      redirectClient.downloadSignedUrlText("https://reports.apple.example/no-location"),
    ).rejects.toBeInstanceOf(RedirectBlockedError);
  });

  it("H-06: asc_create_and_submit_review checks previews on secondary locales, reuses open READY_FOR_REVIEW drafts, and preserves submissionId on submit error", async () => {
    const dir = makeTempDir();
    let previewState = "PROCESSING";
    let failSubmitPatch = true;
    const postPaths: string[] = [];

    const client = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      sleepImpl: async () => {},
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        const m = (init?.method ?? "GET").toUpperCase();
        if (m === "POST") postPaths.push(u.pathname);

        if (m === "GET" && u.pathname === "/v1/appStoreVersions/ver-h06") {
          return new Response(
            JSON.stringify({
              data: {
                type: "appStoreVersions",
                id: "ver-h06",
                attributes: {
                  versionString: "1.1.0",
                  platform: "MAC_OS",
                  appVersionState: "PREPARE_FOR_SUBMISSION",
                },
                relationships: { build: { data: { type: "builds", id: "b-ok" } } },
              },
              included: [
                {
                  type: "appStoreVersionLocalizations",
                  id: "vl-en",
                  attributes: { locale: "en-US", keywords: "video" },
                },
                {
                  type: "appStoreVersionLocalizations",
                  id: "vl-de",
                  attributes: { locale: "de-DE", keywords: "aufnahme" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (m === "GET" && u.pathname.includes("/appInfos")) {
          return new Response(
            JSON.stringify({
              data: [{ type: "appInfos", id: "info-1" }],
              included: [
                {
                  type: "appInfoLocalizations",
                  id: "il-en",
                  attributes: { locale: "en-US", name: "Studio", subtitle: "Capture" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (m === "GET" && u.pathname === "/v1/builds/b-ok") {
          return new Response(
            JSON.stringify({
              data: {
                type: "builds",
                id: "b-ok",
                attributes: {
                  processingState: "VALID",
                  expired: false,
                  usesNonExemptEncryption: false,
                },
              },
            }),
            { status: 200 },
          );
        }
        if (m === "GET" && u.pathname === "/v1/appStoreVersionLocalizations/vl-de/appPreviewSets") {
          return new Response(
            JSON.stringify({
              data: [{ type: "appPreviewSets", id: "ps-de" }],
              included: [
                {
                  type: "appPreviews",
                  id: "pv-de",
                  attributes: {
                    fileName: "demo-de.mov",
                    assetDeliveryState: { state: previewState },
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (m === "GET" && u.pathname.endsWith("/reviewSubmissions")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "reviewSubmissions",
                  id: "draft-existing-77",
                  attributes: { state: "READY_FOR_REVIEW", platform: "MAC_OS" },
                  relationships: {
                    items: { data: [{ type: "reviewSubmissionItems", id: "item-existing-ver" }] },
                  },
                },
              ],
              included: [
                {
                  type: "reviewSubmissionItems",
                  id: "item-existing-ver",
                  relationships: {
                    appStoreVersion: { data: { type: "appStoreVersions", id: "ver-h06" } },
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (m === "PATCH" && u.pathname === "/v1/reviewSubmissions/draft-existing-77") {
          if (failSubmitPatch) {
            return new Response(
              JSON.stringify({ errors: [{ detail: "App Privacy not published" }] }),
              { status: 409 },
            );
          }
          return new Response(
            JSON.stringify({
              data: { id: "draft-existing-77", attributes: { state: "WAITING_FOR_REVIEW" } },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({
        ASC_TOOLSETS: "all",
        ASC_DEFAULT_APP_ID: "1234567890",
        ASC_AUDIT_LOG_PATH: join(dir, "audit.jsonl"),
      }),
      client,
    });
    const submit = getTool(registry, "asc_create_and_submit_review");

    // 1. Secondary locale (de-DE) unfinished App Preview blocks submission
    await expect(
      submit.handler(
        { versionId: "ver-h06", confirm: true, reason: "Submit" },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/demo-de\.mov' \(de-DE\) is still in state 'PROCESSING'/);

    // 2. Preview complete, existing draft reused, final PATCH 409 preserves submissionId + portalUrl
    previewState = "COMPLETE";
    await expect(
      submit.handler(
        { versionId: "ver-h06", confirm: true, reason: "Submit" },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/Draft reviewSubmission 'draft-existing-77'/);
    expect(postPaths).toEqual([]); // neither reviewSubmissions nor already-attached reviewSubmissionItems re-POSTed!

    // 3. Re-running resumes and completes cleanly
    failSubmitPatch = false;
    const ok = await submit.handler(
      { versionId: "ver-h06", confirm: true, reason: "Resume submit" },
      context,
      noopProgress,
    );
    expect(ok.structuredContent).toMatchObject({
      submissionId: "draft-existing-77",
      reusedExistingDraft: true,
    });
  });

  it("M-01..M-07 & L-02..L-04: covers short-read chunk rejection, IAP lock pre-check, partial PATCH ergonomics, circular/proto redaction, 0x0 images, defineTool, and tail audit-log", async () => {
    const dir = makeTempDir();

    // M-01: Short read (file truncated to 5 bytes when op.length is 10) & >64 MiB chunk rejection
    const shortFile = join(dir, "short.bin");
    writeFileSync(shortFile, Buffer.from("12345"));
    const dummyClient = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      fetchImpl: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
    });
    await expect(
      executeUploadOperations({
        client: dummyClient,
        filePath: shortFile,
        uploadOperations: [{ url: "https://uploads.apple.example/1", offset: 0, length: 10 }],
      }),
    ).rejects.toThrow(/got 5 bytes/);

    await expect(
      executeUploadOperations({
        client: dummyClient,
        filePath: shortFile,
        uploadOperations: [
          { url: "https://uploads.apple.example/1", offset: 0, length: 70 * 1024 * 1024 },
        ],
      }),
    ).rejects.toThrow(/exceeds 64 MiB/);

    // M-07: Circular object + __proto__ redaction & 0x0 image dimensions
    const cyclic: Record<string, unknown> = { password: "secret" };
    cyclic.self = cyclic;
    Object.defineProperty(cyclic, "__proto__", {
      value: { polluted: "nope" },
      enumerable: true,
    });
    const safeCyclic = redactSecrets(cyclic);
    expect(safeCyclic.password).toBe("[REDACTED]");
    expect(safeCyclic.self).toBe("[Circular]");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const zeroPng = join(dir, "zero.png");
    writeFileSync(zeroPng, buildPngHeader(0, 100));
    expect(() => inspectImageFile(zeroPng)).toThrow(/Invalid PNG dimensions/);

    const zeroJpg = join(dir, "zero.jpg");
    writeFileSync(zeroJpg, buildJpegHeader(100, 0));
    expect(() => inspectImageFile(zeroJpg)).toThrow(/Invalid JPEG dimensions/);

    // M-02, M-03, M-06 & L-04 domain checks
    const rgbPng = join(dir, "ok.png");
    writeFileSync(rgbPng, buildPngHeader(1024, 1024));
    let rdStatus = 401;
    const sentBodies: Array<{ method: string; path: string; body: unknown }> = [];

    const domClient = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      maxGetRetries: 1,
      sleepImpl: async () => {},
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        const m = (init?.method ?? "GET").toUpperCase();
        const b = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        sentBodies.push({ method: m, path: u.pathname, body: b });

        if (u.pathname.endsWith("/appStoreReviewDetail")) {
          return new Response(JSON.stringify({ errors: [{ title: "Err" }] }), { status: rdStatus });
        }
        if (u.pathname === "/v2/inAppPurchases/iap-locked") {
          return new Response(
            JSON.stringify({
              data: { id: "iap-locked", attributes: { state: "IN_REVIEW" } },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ data: { id: "ok-1" } }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({
        ASC_TOOLSETS: "all",
        ASC_DEFAULT_APP_ID: "1234567890",
        ASC_AUDIT_LOG_PATH: join(dir, "audit.jsonl"),
      }),
      policy: PolicyConfigSchema.parse({ defaultPlatform: "VISION_OS" }),
      client: domClient,
    });

    // M-03: 401 on reviewDetail GET is NOT swallowed as 404, whereas 404 routes to POST
    await expect(
      getTool(registry, "asc_update_review_details").handler(
        { versionId: "v-1", notes: "Hi", dryRun: true },
        context,
        noopProgress,
      ),
    ).rejects.toBeInstanceOf(AscApiError);
    rdStatus = 404;
    const rdDry = await getTool(registry, "asc_update_review_details").handler(
      { versionId: "v-1", notes: "Hi", dryRun: true },
      context,
      noopProgress,
    );
    expect((rdDry.structuredContent as { method: string }).method).toBe("POST");

    // M-02: Locked IN_REVIEW IAP blocks asc_upload_iap_review_screenshot before deleting screenshot
    await expect(
      getTool(registry, "asc_upload_iap_review_screenshot").handler(
        { iapId: "iap-locked", filePath: rgbPng, confirm: true, reason: "Try locked IAP" },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/locked in 'IN_REVIEW'/);

    // M-02: Post-delete upload failure includes explicit Recovery note on IAP review screenshot & full media set
    const failAfterDeleteClient = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      sleepImpl: async () => {},
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        const m = (init?.method ?? "GET").toUpperCase();
        if (m === "GET" && u.pathname === "/v2/inAppPurchases/iap-rec") {
          return new Response(
            JSON.stringify({
              data: { id: "iap-rec", attributes: { state: "MISSING_METADATA" } },
              included: [{ type: "inAppPurchaseAppStoreReviewScreenshots", id: "old-iap-ss" }],
            }),
            { status: 200 },
          );
        }
        if (m === "GET" && u.pathname.includes("/appScreenshotSets")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "appScreenshotSets",
                  id: "set-cap",
                  attributes: { screenshotDisplayType: "APP_DESKTOP" },
                  relationships: {
                    appScreenshots: {
                      data: Array.from({ length: 10 }, (_, i) => ({
                        type: "appScreenshots",
                        id: `s-${i + 1}`,
                      })),
                    },
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (m === "DELETE") return new Response(null, { status: 204 });
        if (m === "POST") {
          return new Response(JSON.stringify({ errors: [{ title: "Reserve failed" }] }), {
            status: 409,
          });
        }
        return new Response(JSON.stringify({ data: {} }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const recApp = createAppStoreConnectServer({
      config: loadConfig({
        ASC_TOOLSETS: "all",
        ASC_DEFAULT_APP_ID: "1234567890",
        ASC_AUDIT_LOG_PATH: join(dir, "rec-audit.jsonl"),
      }),
      client: failAfterDeleteClient,
    });
    await expect(
      getTool(recApp.registry, "asc_upload_iap_review_screenshot").handler(
        { iapId: "iap-rec", filePath: rgbPng, confirm: true, reason: "Test recovery note" },
        recApp.context,
        noopProgress,
      ),
    ).rejects.toThrow(/Recovery note: previous review screenshot 'old-iap-ss' was already deleted/);
    await expect(
      getTool(recApp.registry, "asc_replace_media_slot").handler(
        {
          versionLocalizationId: "vl-1",
          assetKind: "screenshot",
          displayType: "APP_DESKTOP",
          replaceAssetId: "s-1",
          filePath: rgbPng,
          deleteFirstWhenFull: true,
          confirm: true,
          reason: "Test full set recovery note",
        },
        recApp.context,
        noopProgress,
      ),
    ).rejects.toThrow(/Recovery note: Old screenshot 's-1' was already deleted/);

    // M-06: Partial PATCH on nomination & beta group, plus subscriptionId on promoted purchase
    await getTool(registry, "asc_upsert_nomination").handler(
      { nominationId: "nom-9", submitted: true, confirm: true, reason: "Submit existing draft" },
      context,
      noopProgress,
    );
    const nomPatch = sentBodies.find((s) => s.path === "/v1/nominations/nom-9");
    expect(nomPatch?.body).toEqual({
      data: { type: "nominations", id: "nom-9", attributes: { submitted: true } },
    });

    await getTool(registry, "asc_upsert_beta_group").handler(
      { groupId: "grp-9", publicLinkEnabled: false, confirm: true, reason: "Disable public link" },
      context,
      noopProgress,
    );
    const grpPatch = sentBodies.find((s) => s.path === "/v1/betaGroups/grp-9");
    expect(grpPatch?.body).toEqual({
      data: { type: "betaGroups", id: "grp-9", attributes: { publicLinkEnabled: false } },
    });

    await getTool(registry, "asc_upsert_promoted_iap").handler(
      {
        subscriptionId: "sub-77",
        visibleForAllUsers: true,
        confirm: true,
        reason: "Promote auto-renewable subscription",
      },
      context,
      noopProgress,
    );
    const promoPost = sentBodies.find(
      (s) => s.method === "POST" && s.path === "/v1/promotedPurchases",
    );
    expect(promoPost?.body).toMatchObject({
      data: {
        relationships: {
          subscription: { data: { type: "subscriptions", id: "sub-77" } },
        },
      },
    });

    // L-04: Portal deep links default to policy.defaultPlatform (VISION_OS -> visionos)
    const linksRes = await getTool(registry, "asc_get_portal_action_links").handler(
      {},
      context,
      noopProgress,
    );
    expect(
      (linksRes.structuredContent as { links: { inflightVersion: string } }).links.inflightVersion,
    ).toContain("/visionos/");

    // L-02: defineTool compile-time typed args helper
    const sampleTypedTool = defineTool({
      name: "asc_sample_typed",
      toolset: "audit",
      isWrite: false,
      description: "Sample typed tool verification.",
      annotations: {
        title: "Sample Typed Tool",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: { count: z.number().int() },
      async handler(args) {
        const doubled: number = args.count * 2;
        return okResult("ok", { doubled });
      },
    });
    const sampleOut = await sampleTypedTool.handler({ count: 21 }, context, noopProgress);
    expect((sampleOut.structuredContent as { doubled: number }).doubled).toBe(42);

    // L-03: Reverse-tail audit-log CLI skips malformed line and returns latest limit entries
    const auditFile = join(dir, "tail-audit.jsonl");
    writeFileSync(
      auditFile,
      [
        JSON.stringify({
          ts: "t1",
          tool: "a",
          method: "POST",
          path: "/v1/a",
          dryRun: true,
          reason: "r1",
          outcome: "dry_run",
        }),
        "not-valid-json",
        JSON.stringify({
          ts: "t2",
          tool: "b",
          method: "PATCH",
          path: "/v1/b",
          dryRun: false,
          reason: "r2",
          outcome: "ok",
        }),
      ].join("\n"),
    );
    const prevAuditEnv = process.env.ASC_AUDIT_LOG_PATH;
    const chunks: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      process.env.ASC_AUDIT_LOG_PATH = auditFile;
      expect(runAuditLogCli(["--limit", "1", "--json"])).toBe(0);
      const parsed = JSON.parse(chunks.join("")) as {
        shownEntries: number;
        entries: Array<{ tool: string }>;
      };
      expect(parsed.shownEntries).toBe(1);
      expect(parsed.entries[0]?.tool).toBe("b");
    } finally {
      writeSpy.mockRestore();
      if (prevAuditEnv === undefined) delete process.env.ASC_AUDIT_LOG_PATH;
      else process.env.ASC_AUDIT_LOG_PATH = prevAuditEnv;
    }
  });
});
