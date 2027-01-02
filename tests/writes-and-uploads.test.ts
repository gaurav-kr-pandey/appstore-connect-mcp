import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AscTokenManager } from "../src/auth/jwt.js";
import { ReadOnlyBlockedError } from "../src/client/errors.js";
import { AscHttpClient } from "../src/client/http.js";
import { loadConfig } from "../src/config.js";
import { PolicyConfigSchema } from "../src/policy/config.js";
import { createAppStoreConnectServer } from "../src/server.js";
import type { ToolRegistry } from "../src/tools/registry.js";
import type { ProgressReporter, RegisteredToolSpec } from "../src/tools/types.js";
import {
  type AppleUploadOperation,
  executeUploadOperations,
} from "../src/upload/chunked-uploader.js";
import {
  computeFileChecksums,
  inspectImageFile,
  inspectVideoFile,
} from "../src/upload/media-inspector.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "asc-mcp-writes-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Generates a minimal valid PNG binary header with specified width, height, colorType, and optional tRNS chunk.
 */
function buildSyntheticPng(
  width: number,
  height: number,
  colorType: number,
  includeTrns = false,
): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = colorType; // 2 = RGB, 6 = RGBA
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrChunk = Buffer.concat([ihdrLen, Buffer.from("IHDR"), ihdrData, Buffer.alloc(4)]);

  const chunks = [sig, ihdrChunk];
  if (includeTrns) {
    const trnsLen = Buffer.alloc(4);
    trnsLen.writeUInt32BE(2, 0);
    chunks.push(
      Buffer.concat([trnsLen, Buffer.from("tRNS"), Buffer.from([0, 0]), Buffer.alloc(4)]),
    );
  }
  const iendLen = Buffer.alloc(4);
  chunks.push(Buffer.concat([iendLen, Buffer.from("IEND"), Buffer.alloc(4)]));
  return Buffer.concat(chunks);
}

/**
 * Generates a minimal valid JPEG containing SOI + SOF0 dimensions.
 */
function buildSyntheticJpeg(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  buf[0] = 0xff;
  buf[1] = 0xd8; // SOI
  buf[2] = 0xff;
  buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[22] = 0xff;
  buf[23] = 0xd9; // EOI
  return buf;
}

/**
 * Generates a minimal ISO BMFF MP4 buffer with ftyp + mvhd box encoding durationSeconds.
 */
function buildSyntheticMp4(durationSeconds: number): Buffer {
  const ftyp = Buffer.alloc(16);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write("ftypmp42", 4, "ascii");

  const mvhd = Buffer.alloc(36);
  mvhd.writeUInt32BE(36, 0);
  mvhd.write("mvhd", 4, "ascii");
  mvhd[8] = 0; // version 0
  mvhd.writeUInt32BE(1000, 20); // timescale = 1000
  mvhd.writeUInt32BE(Math.round(durationSeconds * 1000), 24); // duration in timescale units
  return Buffer.concat([ftyp, mvhd]);
}

interface RecordedCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  rawBytes?: Uint8Array;
}

function makeStatefulMockClient(
  router: (
    call: RecordedCall,
  ) => { status?: number; body?: unknown } | Promise<{ status?: number; body?: unknown }>,
  readOnly = false,
) {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const tm = new AscTokenManager({
    issuerId: "00000000-0000-4000-8000-000000000099",
    keyId: "WRITETEST1",
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    privateKeySource: "env",
  });

  const calls: RecordedCall[] = [];
  const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers && !(init.headers instanceof Headers)) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
    }
    let body: unknown;
    let rawBytes: Uint8Array | undefined;
    if (typeof init?.body === "string") {
      body = JSON.parse(init.body);
    } else if (init?.body instanceof Uint8Array) {
      rawBytes = init.body;
    }

    const recorded: RecordedCall = { method, url, headers, body, rawBytes };
    calls.push(recorded);
    const res = await router(recorded);
    const status = res.status ?? 200;
    return new Response(status === 204 ? null : JSON.stringify(res.body ?? { data: {} }), {
      status,
      headers: { "content-type": "application/json" },
    });
  });

  const client = new AscHttpClient(tm, {
    baseUrl: "https://api.appstoreconnect.apple.com",
    readOnly,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    sleepImpl: async () => {},
  });

  return { client, calls };
}

function getTool(registry: ToolRegistry, name: string): RegisteredToolSpec {
  const spec = registry.getRegisteredSpecs().find((s) => s.name === name);
  if (!spec) throw new Error(`Expected tool '${name}'`);
  return spec;
}

const noopProgress: ProgressReporter = {
  async report() {},
};

describe("Pure-JS Media Inspector & Checksums", () => {
  it("inspects opaque RGB PNG, RGBA alpha PNG, tRNS PNG, JPEG, and MP4 durations", async () => {
    const dir = makeTempDir();
    const rgbPng = join(dir, "opaque.png");
    const rgbaPng = join(dir, "alpha.png");
    const trnsPng = join(dir, "trns.png");
    const jpg = join(dir, "shot.jpg");
    const okMp4 = join(dir, "preview-20s.mp4");
    const shortMp4 = join(dir, "preview-10s.mp4");

    writeFileSync(rgbPng, buildSyntheticPng(2880, 1800, 2));
    writeFileSync(rgbaPng, buildSyntheticPng(2880, 1800, 6));
    writeFileSync(trnsPng, buildSyntheticPng(1280, 800, 2, true));
    writeFileSync(jpg, buildSyntheticJpeg(1290, 2796));
    writeFileSync(okMp4, buildSyntheticMp4(20));
    writeFileSync(shortMp4, buildSyntheticMp4(10));

    expect(inspectImageFile(rgbPng)).toMatchObject({
      format: "png",
      width: 2880,
      height: 1800,
      hasAlpha: false,
    });
    expect(inspectImageFile(rgbaPng).hasAlpha).toBe(true);
    expect(inspectImageFile(trnsPng).hasAlpha).toBe(true);
    expect(inspectImageFile(jpg)).toMatchObject({
      format: "jpeg",
      width: 1290,
      height: 2796,
      hasAlpha: false,
    });
    expect(inspectVideoFile(okMp4)).toMatchObject({
      format: "mp4",
      mimeType: "video/mp4",
      durationSeconds: 20,
    });
    expect(inspectVideoFile(shortMp4).durationSeconds).toBe(10);

    const sums = await computeFileChecksums(rgbPng);
    expect(sums.md5).toMatch(/^[a-f0-9]{32}$/);
    expect(sums.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(sums.fileSize).toBeGreaterThan(24);
  });

  it("enforces readOnly and HTTPS on putPresignedChunk and strips Authorization headers", async () => {
    const { client: roClient } = makeStatefulMockClient(() => ({ status: 200 }), true);
    await expect(
      roClient.putPresignedChunk("https://uploads.example.com/p1", {}, Buffer.from("abc")),
    ).rejects.toBeInstanceOf(ReadOnlyBlockedError);

    const { client, calls } = makeStatefulMockClient(() => ({ status: 200 }));
    await expect(
      client.putPresignedChunk("http://insecure.example.com/p1", {}, Buffer.from("abc")),
    ).rejects.toThrow(/non-HTTPS/i);

    await client.putPresignedChunk(
      "https://uploads.example.com/p1",
      { Authorization: "Bearer should-be-stripped", "Content-MD5": "xyz" },
      Buffer.from("hello"),
    );
    expect(calls[0]?.headers.authorization).toBeUndefined();
    expect(calls[0]?.headers["content-md5"]).toBe("xyz");
  });
});

describe("Apps, Versions & TestFlight Writes", () => {
  it("asc_update_app_info blocks Guideline 5.2.5 trademarks before writing, and asc_update_app_tag_visibility sends exact visibleInAppStore key", async () => {
    const dir = makeTempDir();
    const auditPath = join(dir, "audit.jsonl");
    const { client, calls } = makeStatefulMockClient((call) => {
      if (call.url.includes("/appInfos")) {
        return {
          body: {
            data: [
              {
                type: "appInfos",
                id: "info-1",
                relationships: { ageRatingDeclaration: { data: { id: "age-1" } } },
              },
            ],
            included: [
              { type: "appInfoLocalizations", id: "il-en", attributes: { locale: "en-US" } },
            ],
          },
        };
      }
      return { body: { data: { id: "tag-1", attributes: { visibleInAppStore: true } } } };
    });

    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({
        ASC_TOOLSETS: "all",
        ASC_DEFAULT_APP_ID: "1234567890",
        ASC_AUDIT_LOG_PATH: auditPath,
      }),
      client,
    });

    const updateInfo = getTool(registry, "asc_update_app_info");
    await expect(
      updateInfo.handler(
        {
          localizations: [{ locale: "en-US", name: "Studio for Mac" }],
          confirm: true,
          reason: "Test trademark block",
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/Guideline 5.2.5/);
    expect(calls).toHaveLength(0);

    // Clean update works and normalizes human-readable "Photo & Video" -> "PHOTO_AND_VIDEO"
    await updateInfo.handler(
      {
        primaryCategoryId: "Photo & Video",
        localizations: [{ locale: "en-US", name: "Studio Capture", subtitle: "4K Video Capture" }],
        confirm: true,
        reason: "Update category and clean name",
      },
      context,
      noopProgress,
    );
    const infoPatch = calls.find(
      (c) => c.method === "PATCH" && c.url.endsWith("/v1/appInfos/info-1"),
    );
    expect(infoPatch).toBeDefined();
    expect(
      (
        infoPatch?.body as {
          data?: { relationships?: { primaryCategory?: { data?: { id?: string } } } };
        }
      )?.data?.relationships?.primaryCategory?.data?.id,
    ).toBe("PHOTO_AND_VIDEO");

    // Contract test for exact wire key `visibleInAppStore`
    const updateTag = getTool(registry, "asc_update_app_tag_visibility");
    await updateTag.handler(
      { tagId: "tag-1", visibleInAppStore: true, confirm: true, reason: "Enable tag" },
      context,
      noopProgress,
    );
    const tagCall = calls.find((c) => c.url.endsWith("/v1/appTags/tag-1"));
    const tagBody = tagCall?.body as { data?: { attributes?: { visibleInAppStore?: boolean } } };
    expect(tagBody?.data?.attributes?.visibleInAppStore).toBe(true);
  });

  it("asc_attach_build enforces minOsVersionFloor, and asc_sync_version_localizations lints, diffs, isolates 409s, and streams progress", async () => {
    const dir = makeTempDir();
    const auditPath = join(dir, "audit.jsonl");

    const { client, calls } = makeStatefulMockClient((call) => {
      if (call.url.includes("/v1/builds/build-bad-os")) {
        return {
          body: {
            data: { type: "builds", id: "build-bad-os", attributes: { processingState: "VALID" } },
            included: [
              { type: "buildBundles", id: "bb-1", attributes: { minimumOsVersion: "26.5" } },
            ],
          },
        };
      }
      if (call.url.includes("/v1/builds/build-good")) {
        return {
          body: {
            data: { type: "builds", id: "build-good", attributes: { processingState: "VALID" } },
            included: [
              { type: "buildBundles", id: "bb-2", attributes: { minimumOsVersion: "15.0" } },
            ],
          },
        };
      }
      if (call.method === "GET" && call.url.includes("/appStoreVersionLocalizations")) {
        return {
          body: {
            data: [
              {
                type: "appStoreVersionLocalizations",
                id: "vl-en",
                attributes: { locale: "en-US", keywords: "old,kw" },
              },
              {
                type: "appStoreVersionLocalizations",
                id: "vl-fr",
                attributes: { locale: "fr-FR", keywords: "same" },
              },
            ],
          },
        };
      }
      if (call.method === "PATCH" && call.url.endsWith("/v1/appStoreVersionLocalizations/vl-en")) {
        return {
          status: 409,
          body: { errors: [{ code: "STATE_ERROR", detail: "WAITING_FOR_REVIEW locked" }] },
        };
      }
      return { status: 200, body: { data: { id: "new-id" } } };
    });

    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({
        ASC_TOOLSETS: "all",
        ASC_DEFAULT_APP_ID: "1234567890",
        ASC_AUDIT_LOG_PATH: auditPath,
      }),
      policy: PolicyConfigSchema.parse({ minOsVersionFloor: "15.0" }),
      client,
    });

    const attach = getTool(registry, "asc_attach_build");
    await expect(
      attach.handler(
        { versionId: "ver-1", buildId: "build-bad-os", confirm: true, reason: "Attach build" },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/26\.5/);

    await attach.handler(
      { versionId: "ver-1", buildId: "build-good", confirm: true, reason: "Attach 15.0 build" },
      context,
      noopProgress,
    );
    expect(
      calls.some(
        (c) =>
          c.method === "PATCH" && c.url.endsWith("/v1/appStoreVersions/ver-1/relationships/build"),
      ),
    ).toBe(true);

    // Sync localizations: rejects Guideline 2.3.7 first
    const sync = getTool(registry, "asc_sync_version_localizations");
    await expect(
      sync.handler(
        {
          versionId: "ver-1",
          locales: [{ locale: "en-US", promotionalText: "Get it Free for $0!" }],
          confirm: true,
          reason: "Bad promo",
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/Guideline 2\.3\.7/);

    // Sync executes: en-US hits 409 locked (isolated), de-DE created, fr-FR unchanged
    const progressMsgs: string[] = [];
    const syncRes = await sync.handler(
      {
        versionId: "ver-1",
        locales: [
          { locale: "en-US", keywords: "clean,recorder" },
          { locale: "fr-FR", keywords: "same" },
          { locale: "de-DE", keywords: "aufnahme,video" },
        ],
        confirm: true,
        reason: "Batch locale sync",
      },
      context,
      {
        async report(_p, _t, m) {
          if (m) progressMsgs.push(m);
        },
      },
    );
    const syncData = syncRes.structuredContent as {
      created: string[];
      unchanged: string[];
      lockedOrFailed: Array<{ locale: string }>;
    };
    expect(syncData.created).toEqual(["de-DE"]);
    expect(syncData.unchanged).toEqual(["fr-FR"]);
    expect(syncData.lockedOrFailed[0]?.locale).toBe("en-US");
    expect(progressMsgs).toHaveLength(2);
  });

  it("asc_upload_build runs API 4.1 multi-chunk upload with SHA-256+MD5 checksums and blocks duplicates", async () => {
    const dir = makeTempDir();
    const pkgPath = join(dir, "MyApp.pkg");
    const content = Buffer.from("0123456789ABCDEF");
    writeFileSync(pkgPath, content);

    let duplicateExists = false;
    const uploadedChunks: Buffer[] = [];
    const { client, calls } = makeStatefulMockClient((call) => {
      if (call.method === "GET" && call.url.includes("/v1/builds?")) {
        return { body: { data: duplicateExists ? [{ id: "dup-build" }] : [] } };
      }
      if (call.method === "POST" && call.url.endsWith("/v1/buildUploads")) {
        return { status: 201, body: { data: { id: "bu-1" } } };
      }
      if (call.method === "POST" && call.url.endsWith("/v1/buildUploadFiles")) {
        return {
          status: 201,
          body: {
            data: {
              id: "buf-1",
              attributes: {
                uploadOperations: [
                  {
                    url: "https://uploads.apple.example/chunk-1",
                    offset: 0,
                    length: 8,
                    requestHeaders: [{ name: "Content-Type", value: "application/octet-stream" }],
                  },
                  {
                    url: "https://uploads.apple.example/chunk-2",
                    offset: 8,
                    length: 8,
                    requestHeaders: [{ name: "Content-Type", value: "application/octet-stream" }],
                  },
                ],
              },
            },
          },
        };
      }
      if (call.method === "PUT" && call.url.startsWith("https://uploads.apple.example/")) {
        if (call.rawBytes) uploadedChunks.push(Buffer.from(call.rawBytes));
        return { status: 200 };
      }
      if (call.method === "GET" && call.url.endsWith("/v1/buildUploadFiles/buf-1")) {
        return {
          body: {
            data: {
              id: "buf-1",
              attributes: { assetDeliveryState: { state: "COMPLETE", errors: [] } },
            },
          },
        };
      }
      return { status: 200, body: { data: { id: "buf-1" } } };
    });

    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({
        ASC_TOOLSETS: "all",
        ASC_DEFAULT_APP_ID: "1234567890",
        ASC_AUDIT_LOG_PATH: join(dir, "audit.jsonl"),
      }),
      client,
    });
    const uploadBuild = getTool(registry, "asc_upload_build");

    // Duplicate pre-check blocks
    duplicateExists = true;
    await expect(
      uploadBuild.handler(
        {
          filePath: pkgPath,
          platform: "MAC_OS",
          version: "1.0.3",
          buildNumber: "100",
          confirm: true,
          reason: "Duplicate check",
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/Duplicate build/);

    // Full 5-step API 4.1 upload succeeds
    duplicateExists = false;
    const res = await uploadBuild.handler(
      {
        filePath: pkgPath,
        platform: "MAC_OS",
        version: "1.0.3",
        buildNumber: "101",
        confirm: true,
        reason: "Upload macOS pkg",
      },
      context,
      noopProgress,
    );
    expect(Buffer.concat(uploadedChunks).toString("utf8")).toBe("0123456789ABCDEF");
    const commitCall = calls.find(
      (c) => c.method === "PATCH" && c.url.endsWith("/v1/buildUploadFiles/buf-1"),
    );
    const commitBody = commitCall?.body as {
      data?: {
        attributes?: {
          sourceFileChecksums?: { file: { algorithm: string }; composite: { algorithm: string } };
        };
      };
    };
    const checksums = commitBody?.data?.attributes?.sourceFileChecksums;
    expect(checksums?.file.algorithm).toBe("SHA_256");
    expect(checksums?.composite.algorithm).toBe("MD5");
    expect((res.structuredContent as { deliveryState: string }).deliveryState).toBe("COMPLETE");
  });

  it("asc_add_beta_tester falls back to linking existing tester on HTTP 409", async () => {
    const dir = makeTempDir();
    const { client, calls } = makeStatefulMockClient((call) => {
      if (call.method === "POST" && call.url.endsWith("/v1/betaTesters")) {
        return {
          status: 409,
          body: { errors: [{ code: "ENTITY_ERROR", detail: "Already exists" }] },
        };
      }
      if (call.method === "GET" && call.url.includes("/v1/betaTesters?")) {
        return { body: { data: [{ type: "betaTesters", id: "tester-existing" }] } };
      }
      return { status: 204 };
    });

    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({ ASC_TOOLSETS: "all", ASC_AUDIT_LOG_PATH: join(dir, "audit.jsonl") }),
      client,
    });
    const addTester = getTool(registry, "asc_add_beta_tester");
    const res = await addTester.handler(
      {
        email: "qa@example.com",
        betaGroupIds: ["grp-1"],
        confirm: true,
        reason: "Add QA tester",
      },
      context,
      noopProgress,
    );
    expect((res.structuredContent as { mode: string }).mode).toBe("linked_existing_tester");
    expect(
      calls.some(
        (c) =>
          c.method === "POST" && c.url.endsWith("/v1/betaGroups/grp-1/relationships/betaTesters"),
      ),
    ).toBe(true);
  });
});

describe("Media Pipeline & IAP Writes", () => {
  it("asc_upload_media_asset rejects alpha PNG locally, and asc_replace_media_slot uploads -> reorders -> deletes old", async () => {
    const dir = makeTempDir();
    const alphaPng = join(dir, "bad-alpha.png");
    const rgbPng = join(dir, "good-rgb.png");
    writeFileSync(alphaPng, buildSyntheticPng(2880, 1800, 6));
    writeFileSync(rgbPng, buildSyntheticPng(2880, 1800, 2));

    const orderLog: string[] = [];
    const { client } = makeStatefulMockClient((call) => {
      if (call.method === "GET" && call.url.includes("/appScreenshotSets")) {
        return {
          body: {
            data: [
              {
                type: "appScreenshotSets",
                id: "set-1",
                attributes: { screenshotDisplayType: "APP_DESKTOP" },
                relationships: {
                  appScreenshots: {
                    data: [
                      { type: "appScreenshots", id: "ss-old-1" },
                      { type: "appScreenshots", id: "ss-old-2" },
                    ],
                  },
                },
              },
            ],
          },
        };
      }
      if (call.method === "POST" && call.url.endsWith("/v1/appScreenshots")) {
        orderLog.push("reserve");
        const reservedSize =
          (call.body as { data?: { attributes?: { fileSize?: number } } })?.data?.attributes
            ?.fileSize ?? 45;
        return {
          status: 201,
          body: {
            data: {
              id: "ss-new",
              attributes: {
                uploadOperations: [
                  { url: "https://uploads.apple.example/ss", offset: 0, length: reservedSize },
                ],
              },
            },
          },
        };
      }
      if (call.method === "PUT") {
        orderLog.push("put");
        return { status: 200 };
      }
      if (call.method === "PATCH" && call.url.endsWith("/v1/appScreenshots/ss-new")) {
        orderLog.push("commit");
        return { status: 200, body: { data: { id: "ss-new" } } };
      }
      if (call.method === "GET" && call.url.endsWith("/v1/appScreenshots/ss-new")) {
        orderLog.push("poll_complete");
        return {
          body: {
            data: {
              id: "ss-new",
              attributes: { assetDeliveryState: { state: "COMPLETE", errors: [] } },
            },
          },
        };
      }
      if (call.method === "PATCH" && call.url.includes("/relationships/appScreenshots")) {
        orderLog.push("reorder");
        return { status: 204 };
      }
      if (call.method === "DELETE" && call.url.endsWith("/v1/appScreenshots/ss-old-1")) {
        orderLog.push("delete_old");
        return { status: 204 };
      }
      return { status: 200, body: { data: {} } };
    });

    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({ ASC_TOOLSETS: "all", ASC_AUDIT_LOG_PATH: join(dir, "audit.jsonl") }),
      client,
    });

    const upload = getTool(registry, "asc_upload_media_asset");
    await expect(
      upload.handler(
        {
          versionLocalizationId: "vl-1",
          assetKind: "screenshot",
          displayType: "APP_DESKTOP",
          filePath: alphaPng,
          confirm: true,
          reason: "Should fail alpha check",
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/alpha/i);

    const replace = getTool(registry, "asc_replace_media_slot");
    const repRes = await replace.handler(
      {
        versionLocalizationId: "vl-1",
        assetKind: "screenshot",
        displayType: "APP_DESKTOP",
        replaceAssetId: "ss-old-1",
        filePath: rgbPng,
        confirm: true,
        reason: "Replace hero screenshot",
      },
      context,
      noopProgress,
    );
    expect(orderLog).toEqual([
      "reserve",
      "put",
      "commit",
      "poll_complete",
      "reorder",
      "delete_old",
    ]);
    expect((repRes.structuredContent as { finalOrder: string[] }).finalOrder).toEqual([
      "ss-new",
      "ss-old-2",
    ]);
  });

  it("IAP writes enforce availability-first pricing, acknowledgeReplacesAll, and irreversible Family Sharing guards", async () => {
    const dir = makeTempDir();
    let hasAvail = false;
    let iapState = "WAITING_FOR_REVIEW";

    const { client } = makeStatefulMockClient((call) => {
      if (call.method === "GET" && call.url.includes("/v2/inAppPurchases/iap-1")) {
        return {
          body: {
            data: {
              type: "inAppPurchases",
              id: "iap-1",
              attributes: { state: iapState, familySharable: false },
              relationships: hasAvail
                ? {
                    inAppPurchaseAvailability: {
                      data: { type: "inAppPurchaseAvailabilities", id: "av-1" },
                    },
                  }
                : {},
            },
          },
        };
      }
      return { status: 201, body: { data: { id: "sched-1" } } };
    });

    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({ ASC_TOOLSETS: "all", ASC_AUDIT_LOG_PATH: join(dir, "audit.jsonl") }),
      client,
    });

    const setPrice = getTool(registry, "asc_set_iap_price_schedule");
    // Missing availability blocked
    await expect(
      setPrice.handler(
        {
          iapId: "iap-1",
          manualPrices: [{ pricePointId: "pp-1" }],
          acknowledgeReplacesAll: true,
          confirm: true,
          reason: "Set price",
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/availability/i);

    // Availability present, missing acknowledgeReplacesAll blocked
    hasAvail = true;
    await expect(
      setPrice.handler(
        {
          iapId: "iap-1",
          manualPrices: [{ pricePointId: "pp-1" }],
          confirm: true,
          reason: "Set price",
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/acknowledgeReplacesAll/);

    // Family Sharing blocked while WAITING_FOR_REVIEW
    const family = getTool(registry, "asc_enable_iap_family_sharing");
    await expect(
      family.handler(
        { iapId: "iap-1", acknowledgeIrreversible: true, confirm: true, reason: "Enable family" },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/WAITING_FOR_REVIEW/);

    // Approved IAP blocked without acknowledgeIrreversible, then succeeds with it
    iapState = "APPROVED";
    await expect(
      family.handler(
        { iapId: "iap-1", confirm: true, reason: "Enable family" },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/acknowledgeIrreversible/);

    const okFamily = await family.handler(
      { iapId: "iap-1", acknowledgeIrreversible: true, confirm: true, reason: "Enable family" },
      context,
      noopProgress,
    );
    expect((okFamily.structuredContent as { familySharable: boolean }).familySharable).toBe(true);
  });
});

describe("Pre-Submission Policy Gate & Fail-Stop Launch Cutover", () => {
  it("asc_create_and_submit_review blocks REJECTED / minOs / Guideline errors, then bundles version + API 4.4.1 IAP version", async () => {
    const dir = makeTempDir();
    let versionState = "REJECTED";
    let localeName = "ClipCraft for Mac";

    const { client, calls } = makeStatefulMockClient((call) => {
      if (call.method === "GET" && call.url.includes("/v1/appStoreVersions/ver-1")) {
        return {
          body: {
            data: {
              type: "appStoreVersions",
              id: "ver-1",
              attributes: {
                versionString: "1.0.2",
                platform: "MAC_OS",
                appVersionState: versionState,
              },
              relationships: { build: { data: { type: "builds", id: "b-1" } } },
            },
            included: [
              {
                type: "appStoreVersionLocalizations",
                id: "vl-1",
                attributes: { locale: "en-US", keywords: "video,capture" },
              },
            ],
          },
        };
      }
      if (call.method === "GET" && call.url.includes("/appInfos")) {
        return {
          body: {
            data: [{ type: "appInfos", id: "info-1" }],
            included: [
              {
                type: "appInfoLocalizations",
                id: "il-1",
                attributes: { locale: "en-US", name: localeName, subtitle: "4K Video Capture" },
              },
            ],
          },
        };
      }
      if (call.method === "GET" && call.url.includes("/v1/builds/b-1")) {
        return {
          body: {
            data: {
              type: "builds",
              id: "b-1",
              attributes: {
                processingState: "VALID",
                expired: false,
                usesNonExemptEncryption: false,
              },
            },
            included: [
              { type: "buildBundles", id: "bb-1", attributes: { minimumOsVersion: "15.0" } },
            ],
          },
        };
      }
      if (call.method === "POST" && call.url.endsWith("/v1/reviewSubmissions")) {
        return { status: 201, body: { data: { id: "sub-new" } } };
      }
      if (call.method === "POST" && call.url.endsWith("/v1/reviewSubmissionItems")) {
        return { status: 201, body: { data: { id: "rsi-new" } } };
      }
      if (call.method === "PATCH" && call.url.endsWith("/v1/reviewSubmissions/sub-new")) {
        return {
          status: 200,
          body: { data: { id: "sub-new", attributes: { state: "WAITING_FOR_REVIEW" } } },
        };
      }
      return { body: { data: {} } };
    });

    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({
        ASC_TOOLSETS: "all",
        ASC_DEFAULT_APP_ID: "1234567890",
        ASC_AUDIT_LOG_PATH: join(dir, "audit.jsonl"),
      }),
      policy: PolicyConfigSchema.parse({ minOsVersionFloor: "15.0" }),
      client,
    });

    const submit = getTool(registry, "asc_create_and_submit_review");
    await expect(
      submit.handler(
        { versionId: "ver-1", confirm: true, reason: "Submit" },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/REJECTED[\s\S]*Guideline 5\.2\.5/);

    // Fix version state + metadata -> clean submission bundling API 4.4.1 inAppPurchaseVersion
    versionState = "PREPARE_FOR_SUBMISSION";
    localeName = "ClipCraft Studio";
    const okRes = await submit.handler(
      {
        versionId: "ver-1",
        inAppPurchaseVersionIds: ["iapv-1"],
        confirm: true,
        reason: "Submit v1.0.2 + Lifetime Unlock IAP",
      },
      context,
      noopProgress,
    );
    expect((okRes.structuredContent as { submissionId: string }).submissionId).toBe("sub-new");
    expect(
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.url.endsWith("/v1/reviewSubmissionItems") &&
          Boolean(
            (c.body as { data: { relationships: { inAppPurchaseVersion?: unknown } } }).data
              .relationships.inAppPurchaseVersion,
          ),
      ),
    ).toBe(true);
  });

  it("asc_execute_launch_cutover HALTS BEFORE RELEASE if price cutover verification fails (fail-stop), and succeeds end-to-end when verified", async () => {
    const dir = makeTempDir();
    const auditPath = join(dir, "audit.jsonl");
    let verifiedPrice = "14.99"; // Mismatch first -> must halt before release!

    const { client, calls } = makeStatefulMockClient((call) => {
      if (call.method === "GET" && call.url.endsWith("/v1/appStoreVersions/ver-approved")) {
        return {
          body: {
            data: {
              id: "ver-approved",
              attributes: { versionString: "1.0.2", appVersionState: "PENDING_DEVELOPER_RELEASE" },
            },
          },
        };
      }
      if (call.method === "GET" && call.url.endsWith("/v2/inAppPurchases/iap-pro")) {
        return {
          body: {
            data: { id: "iap-pro", attributes: { state: "APPROVED", familySharable: false } },
          },
        };
      }
      if (call.method === "GET" && call.url.includes("/manualPrices")) {
        return {
          body: {
            data: [{ id: "mp-1" }],
            included: [
              {
                type: "appPricePoints",
                id: "pp-free",
                attributes: { customerPrice: verifiedPrice },
              },
            ],
          },
        };
      }
      return { status: 200, body: { data: { id: "ok" } } };
    });

    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({
        ASC_TOOLSETS: "all",
        ASC_DEFAULT_APP_ID: "1234567890",
        ASC_AUDIT_LOG_PATH: auditPath,
      }),
      client,
    });

    const cutover = getTool(registry, "asc_execute_launch_cutover");

    // 1. Fail-stop: price verification mismatch halts BEFORE calling appStoreVersionReleaseRequests!
    await expect(
      cutover.handler(
        {
          versionId: "ver-approved",
          enableFamilySharingIapIds: ["iap-pro"],
          appPriceCutover: {
            baseTerritory: "USA",
            pricePointId: "pp-free",
            expectedCustomerPrice: "0.0",
          },
          releaseMode: "manual",
          acknowledgeIrreversible: true,
          confirm: true,
          reason: "Launch cutover test (expected halt)",
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/Fail-stop halt BEFORE release/);

    expect(calls.some((c) => c.url.endsWith("/v1/appStoreVersionReleaseRequests"))).toBe(false);

    // 2. Now live verification matches 0.0 -> completes Family Sharing -> Price Cutover -> Manual Release!
    verifiedPrice = "0.0";
    const okRes = await cutover.handler(
      {
        versionId: "ver-approved",
        enableFamilySharingIapIds: ["iap-pro"],
        appPriceCutover: {
          baseTerritory: "USA",
          pricePointId: "pp-free",
          expectedCustomerPrice: "0.0",
        },
        releaseMode: "manual",
        acknowledgeIrreversible: true,
        confirm: true,
        reason: "Launch v1.0.2 to App Store",
      },
      context,
      noopProgress,
    );

    expect(calls.some((c) => c.url.endsWith("/v1/appStoreVersionReleaseRequests"))).toBe(true);
    const steps = (okRes.structuredContent as { completedSteps: Array<{ step: string }> })
      .completedSteps;
    expect(steps.map((s) => s.step)).toEqual([
      "family_sharing:iap-pro",
      "app_price_cutover",
      "release:manual",
    ]);

    // Verify audit log captured both the aborted attempt and the successful launch
    const auditEntries = readFileSync(auditPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { outcome: string });
    expect(auditEntries.map((e) => e.outcome)).toEqual(["error", "ok"]);
  });

  it("exercises growth writes (customer review reply, accessibility publish, nomination draft)", async () => {
    const dir = makeTempDir();
    const { client, calls } = makeStatefulMockClient(() => ({
      status: 201,
      body: { data: { id: "res-1", attributes: { state: "DRAFT" } } },
    }));
    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({
        ASC_TOOLSETS: "all",
        ASC_DEFAULT_APP_ID: "1234567890",
        ASC_AUDIT_LOG_PATH: join(dir, "audit.jsonl"),
      }),
      client,
    });

    await getTool(registry, "asc_reply_customer_review").handler(
      {
        reviewId: "rev-1",
        responseBody: "Thank you for the feedback!",
        confirm: true,
        reason: "Reply",
      },
      context,
      noopProgress,
    );
    await getTool(registry, "asc_update_accessibility_declaration").handler(
      {
        declarationId: "acc-1",
        supportsDarkInterface: true,
        publish: true,
        confirm: true,
        reason: "Publish accessibility label",
      },
      context,
      noopProgress,
    );
    await getTool(registry, "asc_upsert_nomination").handler(
      {
        name: "Major 2.0 Launch",
        type: "APP_ENHANCEMENTS",
        description: "Complete native redesign.",
        publishStartDate: "2027-01-15",
        confirm: true,
        reason: "Create draft nomination",
      },
      context,
      noopProgress,
    );

    expect(calls.some((c) => c.url.endsWith("/v1/customerReviewResponses"))).toBe(true);
    expect(calls.some((c) => c.url.endsWith("/v1/accessibilityDeclarations/acc-1"))).toBe(true);
    expect(calls.some((c) => c.url.endsWith("/v1/nominations"))).toBe(true);
  });

  it("exercises remaining Phase 2 & 3 write tools (versions, TestFlight, media, IAP, pricing, review control)", async () => {
    const dir = makeTempDir();
    const rgbPng = join(dir, "iap-review.png");
    writeFileSync(rgbPng, buildSyntheticPng(1024, 1024, 2));

    const { client, calls } = makeStatefulMockClient((call) => {
      if (call.method === "GET" && call.url.includes("/appStoreReviewDetail")) {
        return { body: { data: { id: "rd-1", type: "appStoreReviewDetails" } } };
      }
      if (call.method === "GET" && call.url.includes("/betaAppReviewDetail")) {
        return { body: { data: { id: "brd-1", type: "betaAppReviewDetails" } } };
      }
      if (call.method === "GET" && call.url.includes("/v1/appPreviews/prev-1")) {
        return {
          body: {
            data: { id: "prev-1", attributes: { assetDeliveryState: { state: "COMPLETE" } } },
          },
        };
      }
      if (
        call.method === "GET" &&
        call.url.includes("/v2/inAppPurchases/iap-1?include=appStoreReviewScreenshot")
      ) {
        return {
          body: {
            data: { id: "iap-1" },
            included: [{ type: "inAppPurchaseAppStoreReviewScreenshots", id: "old-ss" }],
          },
        };
      }
      if (
        call.method === "POST" &&
        call.url.endsWith("/v1/inAppPurchaseAppStoreReviewScreenshots")
      ) {
        const reservedSize =
          (call.body as { data?: { attributes?: { fileSize?: number } } })?.data?.attributes
            ?.fileSize ?? 45;
        return {
          status: 201,
          body: {
            data: {
              id: "new-ss",
              attributes: {
                uploadOperations: [
                  {
                    url: "https://uploads.apple.example/iap-ss",
                    offset: 0,
                    length: reservedSize,
                  },
                ],
              },
            },
          },
        };
      }
      if (
        call.method === "GET" &&
        call.url.endsWith("/v1/inAppPurchaseAppStoreReviewScreenshots/new-ss")
      ) {
        return {
          body: {
            data: {
              id: "new-ss",
              attributes: { assetDeliveryState: { state: "COMPLETE", errors: [] } },
            },
          },
        };
      }
      if (call.method === "GET" && call.url.includes("/v1/appStoreVersions/ver-rel")) {
        return {
          body: {
            data: {
              id: "ver-rel",
              attributes: { versionString: "1.0.3", appVersionState: "PENDING_DEVELOPER_RELEASE" },
            },
            included: [{ type: "appStoreVersionPhasedReleases", id: "pr-1" }],
          },
        };
      }
      if (call.method === "GET" && call.url.includes("/v1/reviewSubmissions/sub-cancel")) {
        return {
          body: {
            data: { id: "sub-cancel", attributes: { state: "WAITING_FOR_REVIEW" } },
            included: [
              { type: "reviewSubmissionItems", id: "i1" },
              { type: "reviewSubmissionItems", id: "i2" },
            ],
          },
        };
      }
      if (call.method === "GET" && call.url.includes("/v1/builds/b-exp")) {
        return {
          body: {
            data: { id: "b-exp" },
            included: [
              {
                type: "appStoreVersions",
                id: "v1",
                attributes: { versionString: "1.0.0", appVersionState: "READY_FOR_SALE" },
              },
            ],
          },
        };
      }
      return { status: 200, body: { data: { id: "ok-id", attributes: { state: "OK" } } } };
    });

    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({
        ASC_TOOLSETS: "all",
        ASC_DEFAULT_APP_ID: "1234567890",
        ASC_AUDIT_LOG_PATH: join(dir, "audit.jsonl"),
      }),
      client,
    });

    const c = { confirm: true, reason: "Comprehensive write test" };

    // Versions
    await getTool(registry, "asc_create_version").handler(
      { platform: "MAC_OS", versionString: "1.0.4", ...c },
      context,
      noopProgress,
    );
    await getTool(registry, "asc_update_review_details").handler(
      { versionId: "ver-1", clearDemoCredentials: true, ...c },
      context,
      noopProgress,
    );
    const rdPatch = calls.find(
      (x) => x.method === "PATCH" && x.url.endsWith("/v1/appStoreReviewDetails/rd-1"),
    );
    const rdBody = rdPatch?.body as {
      data?: { attributes?: { demoAccountPassword?: unknown } };
    };
    expect(rdBody?.data?.attributes?.demoAccountPassword).toBeNull();

    // TestFlight
    await getTool(registry, "asc_update_testflight_metadata").handler(
      {
        betaAppLocalization: { locale: "en-US", description: "Updated beta description" },
        betaReviewDetail: { clearDemoCredentials: true },
        betaBuildNotes: { buildId: "b-1", locale: "en-US", whatsNew: "Test export pipeline" },
        ...c,
      },
      context,
      noopProgress,
    );
    await getTool(registry, "asc_upsert_beta_group").handler(
      { name: "External QA", publicLinkEnabled: true, ...c },
      context,
      noopProgress,
    );
    await getTool(registry, "asc_remove_beta_tester").handler(
      { testerId: "t-1", betaGroupIds: ["grp-1"], ...c },
      context,
      noopProgress,
    );
    await getTool(registry, "asc_assign_build_to_beta_group").handler(
      { buildId: "b-1", betaGroupIds: ["grp-1"], submitForBetaReview: true, ...c },
      context,
      noopProgress,
    );
    const expRes = await getTool(registry, "asc_expire_build").handler(
      { buildId: "b-exp", ...c },
      context,
      noopProgress,
    );
    expect(String((expRes.structuredContent as { warning: string }).warning)).toMatch(/1\.0\.0/);

    // Media
    await getTool(registry, "asc_reorder_media").handler(
      { assetKind: "screenshot", setId: "set-1", orderedAssetIds: ["s2", "s1"], ...c },
      context,
      noopProgress,
    );
    await getTool(registry, "asc_delete_media_asset").handler(
      { assetKind: "screenshot", assetId: "s1", ...c },
      context,
      noopProgress,
    );
    await getTool(registry, "asc_set_preview_poster_frame").handler(
      { previewId: "prev-1", previewFrameTimeCode: "00:00:05:00", ...c },
      context,
      noopProgress,
    );

    // IAP
    const createdIap = await getTool(registry, "asc_create_iap").handler(
      {
        name: "Lifetime Pro",
        productId: "com.example.pro",
        inAppPurchaseType: "NON_CONSUMABLE",
        ...c,
      },
      context,
      noopProgress,
    );
    expect(String((createdIap.structuredContent as { warning: string }).warning)).toMatch(
      /permanent/i,
    );
    await getTool(registry, "asc_update_iap").handler(
      { iapId: "iap-1", reviewNote: "Tap Unlock Pro", ...c },
      context,
      noopProgress,
    );
    await getTool(registry, "asc_upsert_iap_localization").handler(
      {
        iapId: "iap-1",
        locale: "en-US",
        name: "Pro Unlock",
        description: "Unlocks all pro features forever.",
        ...c,
      },
      context,
      noopProgress,
    );
    await getTool(registry, "asc_set_iap_availability").handler(
      { iapId: "iap-1", territoryIds: ["USA", "GBR"], ...c },
      context,
      noopProgress,
    );
    const iapSs = await getTool(registry, "asc_upload_iap_review_screenshot").handler(
      { iapId: "iap-1", filePath: rgbPng, ...c },
      context,
      noopProgress,
    );
    expect((iapSs.structuredContent as { replacedPreviousId: string }).replacedPreviousId).toBe(
      "old-ss",
    );
    const promo = await getTool(registry, "asc_upsert_promoted_iap").handler(
      { inAppPurchaseId: "iap-1", visibleForAllUsers: true, ...c },
      context,
      noopProgress,
    );
    expect(
      String((promo.structuredContent as { complianceWarning: string }).complianceWarning),
    ).toMatch(/PurchaseIntent/);
    await getTool(registry, "asc_delete_promoted_iap").handler(
      { promotedPurchaseId: "promo-1", ...c },
      context,
      noopProgress,
    );

    // Pricing & Review Control
    await getTool(registry, "asc_update_app_price_schedule").handler(
      { manualPrices: [{ pricePointId: "pp-free" }], acknowledgeReplacesAll: true, ...c },
      context,
      noopProgress,
    );
    await getTool(registry, "asc_cancel_review_submission").handler(
      { submissionId: "sub-cancel", acknowledgeWithdrawsReview: true, ...c },
      context,
      noopProgress,
    );
    await getTool(registry, "asc_release_version").handler(
      { versionId: "ver-rel", acknowledgeIrreversible: true, ...c },
      context,
      noopProgress,
    );
    await getTool(registry, "asc_set_phased_release").handler(
      { versionId: "ver-rel", action: "pause", ...c },
      context,
      noopProgress,
    );

    expect(calls.some((x) => x.url.endsWith("/v1/appPriceSchedules"))).toBe(true);
    expect(calls.some((x) => x.url.endsWith("/v1/appStoreVersionReleaseRequests"))).toBe(true);
    expect(calls.some((x) => x.url.endsWith("/v1/appStoreVersionPhasedReleases/pr-1"))).toBe(true);
  });

  it("handles partial FileHandle.read chunks, non-faststart >512KB MOV moov-at-end, JPEG 0xFF fill bytes, full 10-slot screenshot replacement, and numeric/phased cutover edge cases", async () => {
    const dir = makeTempDir();

    // 1. JPEG with multiple 0xFF fill bytes before SOF0 (ITU-T.81 B.1.1.2)
    const paddedJpg = join(dir, "padded-fill.jpg");
    const jpgBuf = Buffer.alloc(28);
    jpgBuf[0] = 0xff;
    jpgBuf[1] = 0xd8;
    jpgBuf[2] = 0xff;
    jpgBuf[3] = 0xff;
    jpgBuf[4] = 0xff;
    jpgBuf[5] = 0xc0;
    jpgBuf.writeUInt16BE(11, 6);
    jpgBuf[8] = 8;
    jpgBuf.writeUInt16BE(1800, 9);
    jpgBuf.writeUInt16BE(2880, 11);
    jpgBuf[26] = 0xff;
    jpgBuf[27] = 0xd9;
    writeFileSync(paddedJpg, jpgBuf);
    expect(inspectImageFile(paddedJpg)).toMatchObject({
      format: "jpeg",
      width: 2880,
      height: 1800,
    });

    // 2. Non-faststart QuickTime .mov (> 700 KB) where mdat comes FIRST and moov/mvhd (version 1 64-bit) is at the END
    const tailMov = join(dir, "non-faststart.mov");
    const ftyp = Buffer.alloc(20);
    ftyp.writeUInt32BE(20, 0);
    ftyp.write("ftypqt  ", 4, "ascii");
    const mdatSize = 700 * 1024;
    const mdat = Buffer.alloc(mdatSize);
    mdat.writeUInt32BE(mdatSize, 0);
    mdat.write("mdat", 4, "ascii");
    const mvhdV1 = Buffer.alloc(44);
    mvhdV1.writeUInt32BE(44, 0);
    mvhdV1.write("mvhd", 4, "ascii");
    mvhdV1[8] = 1; // version 1 (64-bit timestamps & duration)
    mvhdV1.writeUInt32BE(600, 28); // timescale = 600
    mvhdV1.writeBigUInt64BE(BigInt(22 * 600), 32); // 22.00s
    const moov = Buffer.alloc(8 + mvhdV1.length);
    moov.writeUInt32BE(moov.length, 0);
    moov.write("moov", 4, "ascii");
    mvhdV1.copy(moov, 8);
    writeFileSync(tailMov, Buffer.concat([ftyp, mdat, moov]));
    expect(inspectVideoFile(tailMov)).toMatchObject({
      format: "mov",
      mimeType: "video/quicktime",
      durationSeconds: 22,
    });

    // 3. executeUploadOperations loops across partial 3-byte read syscalls without truncating chunks
    const sourceBytes = Buffer.from("ABCDEFGHIJKLMNOP");
    const putPayloads: Buffer[] = [];
    const { client: chunkClient } = makeStatefulMockClient((call) => {
      if (call.method === "PUT" && call.rawBytes) {
        putPayloads.push(Buffer.from(call.rawBytes));
      }
      return { status: 200 };
    });
    const fakeOpen = (async () => ({
      async read(buf: Buffer, offset: number, length: number, position: number) {
        const avail = Math.max(0, sourceBytes.length - position);
        const n = Math.min(3, length, avail); // Intentionally short 3-byte read per call!
        sourceBytes.copy(buf, offset, position, position + n);
        return { bytesRead: n, buffer: buf };
      },
      async close() {},
    })) as unknown as typeof import("node:fs/promises").open;

    const ops: AppleUploadOperation[] = [
      { url: "https://uploads.apple.example/p1", offset: 0, length: 10 },
      { url: "https://uploads.apple.example/p2", offset: 10, length: 6 },
    ];
    const upRes = await executeUploadOperations({
      client: chunkClient,
      filePath: "/virtual/archive.pkg",
      uploadOperations: ops,
      openImpl: fakeOpen,
    });
    expect(upRes).toEqual({ chunksUploaded: 2, totalBytes: 16 });
    expect(putPayloads.map((b) => b.toString("utf8"))).toEqual(["ABCDEFGHIJ", "KLMNOP"]);

    // 4. Full 10-slot screenshot set requires deleteFirstWhenFull=true, then deletes -> uploads -> reorders
    const rgbPng = join(dir, "slot10.png");
    writeFileSync(rgbPng, buildSyntheticPng(2880, 1800, 2));
    const tenIds = Array.from({ length: 10 }, (_, i) => `ss-${i + 1}`);
    const fullSetOps: string[] = [];
    const { client: fullClient } = makeStatefulMockClient((call) => {
      if (call.method === "GET" && call.url.includes("/appScreenshotSets")) {
        return {
          body: {
            data: [
              {
                type: "appScreenshotSets",
                id: "set-full",
                attributes: { screenshotDisplayType: "APP_DESKTOP" },
                relationships: {
                  appScreenshots: { data: tenIds.map((id) => ({ type: "appScreenshots", id })) },
                },
              },
            ],
          },
        };
      }
      if (call.method === "DELETE" && call.url.endsWith("/v1/appScreenshots/ss-2")) {
        fullSetOps.push("delete_first");
        return { status: 204 };
      }
      if (call.method === "POST" && call.url.endsWith("/v1/appScreenshots")) {
        fullSetOps.push("reserve");
        const reservedSize =
          (call.body as { data?: { attributes?: { fileSize?: number } } })?.data?.attributes
            ?.fileSize ?? 45;
        return {
          status: 201,
          body: {
            data: {
              id: "ss-replacement",
              attributes: {
                uploadOperations: [
                  {
                    url: "https://uploads.apple.example/full-ss",
                    offset: 0,
                    length: reservedSize,
                  },
                ],
              },
            },
          },
        };
      }
      if (call.method === "GET" && call.url.endsWith("/v1/appScreenshots/ss-replacement")) {
        return {
          body: {
            data: {
              id: "ss-replacement",
              attributes: { assetDeliveryState: { state: "COMPLETE", errors: [] } },
            },
          },
        };
      }
      if (call.method === "PATCH" && call.url.includes("/relationships/appScreenshots")) {
        fullSetOps.push("reorder");
        return { status: 204 };
      }
      return { status: 200, body: { data: { id: "ss-replacement" } } };
    });

    const { registry: fullReg, context: fullCtx } = createAppStoreConnectServer({
      config: loadConfig({ ASC_TOOLSETS: "all", ASC_AUDIT_LOG_PATH: join(dir, "audit.jsonl") }),
      client: fullClient,
    });
    const replaceTool = getTool(fullReg, "asc_replace_media_slot");
    await expect(
      replaceTool.handler(
        {
          versionLocalizationId: "vl-1",
          assetKind: "screenshot",
          displayType: "APP_DESKTOP",
          replaceAssetId: "ss-2",
          filePath: rgbPng,
          confirm: true,
          reason: "Replace slot #2 in full 10-screenshot set",
        },
        fullCtx,
        noopProgress,
      ),
    ).rejects.toThrow(/deleteFirstWhenFull=true/);

    const fullReplaced = await replaceTool.handler(
      {
        versionLocalizationId: "vl-1",
        assetKind: "screenshot",
        displayType: "APP_DESKTOP",
        replaceAssetId: "ss-2",
        filePath: rgbPng,
        deleteFirstWhenFull: true,
        confirm: true,
        reason: "Replace slot #2 in full 10-screenshot set",
      },
      fullCtx,
      noopProgress,
    );
    expect(fullSetOps).toEqual(["delete_first", "reserve", "reorder"]);
    expect((fullReplaced.structuredContent as { finalOrder: string[] }).finalOrder[1]).toBe(
      "ss-replacement",
    );

    // 5. Launch cutover: matches "0" against Apple's "0.0", PATCHes existing phased release, and reports completedSteps on halt
    let applePrice = "9.99";
    const cutoverCalls: RecordedCall[] = [];
    const { client: cutClient } = makeStatefulMockClient((call) => {
      cutoverCalls.push(call);
      if (call.method === "GET" && call.url.includes("/v1/appStoreVersions/ver-phased")) {
        return {
          body: {
            data: {
              id: "ver-phased",
              attributes: { versionString: "2.0.0", appVersionState: "PENDING_DEVELOPER_RELEASE" },
            },
            included: [{ type: "appStoreVersionPhasedReleases", id: "existing-pr-9" }],
          },
        };
      }
      if (call.method === "GET" && call.url.endsWith("/v2/inAppPurchases/iap-1")) {
        return {
          body: { data: { id: "iap-1", attributes: { state: "APPROVED", familySharable: false } } },
        };
      }
      if (call.method === "GET" && call.url.includes("/manualPrices")) {
        return {
          body: {
            data: [{ id: "mp-1" }],
            included: [
              { type: "appPricePoints", id: "pp-0", attributes: { customerPrice: applePrice } },
            ],
          },
        };
      }
      return { status: 200, body: { data: { id: "1234567890" } } };
    });
    const { registry: cutReg, context: cutCtx } = createAppStoreConnectServer({
      config: loadConfig({
        ASC_TOOLSETS: "all",
        ASC_DEFAULT_APP_ID: "1234567890",
        ASC_AUDIT_LOG_PATH: join(dir, "cut-audit.jsonl"),
      }),
      client: cutClient,
    });
    const cutTool = getTool(cutReg, "asc_execute_launch_cutover");

    // Halt after Step A reports completedSteps clearly
    await expect(
      cutTool.handler(
        {
          versionId: "ver-phased",
          enableFamilySharingIapIds: ["iap-1"],
          appPriceCutover: { pricePointId: "pp-0", expectedCustomerPrice: "0" },
          releaseMode: "phased",
          acknowledgeIrreversible: true,
          confirm: true,
          reason: "Test partial completion visibility",
        },
        cutCtx,
        noopProgress,
      ),
    ).rejects.toThrow(/Completed steps before halt: family_sharing:iap-1/);

    // Numeric match: expectedCustomerPrice "0" matches Apple's "0.0", and existing phased release uses PATCH (not POST 409)
    applePrice = "0.0";
    const phasedOk = await cutTool.handler(
      {
        versionId: "ver-phased",
        appPriceCutover: { pricePointId: "pp-0", expectedCustomerPrice: "0" },
        releaseMode: "phased",
        acknowledgeIrreversible: true,
        confirm: true,
        reason: "Phased launch with numeric price match",
      },
      cutCtx,
      noopProgress,
    );
    expect(phasedOk.isError).toBeFalsy();
    expect(
      cutoverCalls.some(
        (c) =>
          c.method === "PATCH" && c.url.endsWith("/v1/appStoreVersionPhasedReleases/existing-pr-9"),
      ),
    ).toBe(true);
  });

  it("asc_create_and_submit_review blocks missing demo password, MISSING_METADATA promoted IAP, and AWAITING_UPLOAD screenshot, then bundles subscriptionVersionIds", async () => {
    const dir = makeTempDir();
    let demoPassword: string | null = null;
    let promoState = "MISSING_METADATA";
    let screenshotState = "AWAITING_UPLOAD";

    const { client, calls } = makeStatefulMockClient((call) => {
      if (call.method === "GET" && call.url.includes("/v1/appStoreVersions/ver-gate")) {
        return {
          body: {
            data: {
              type: "appStoreVersions",
              id: "ver-gate",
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
                attributes: { locale: "en-US", keywords: "studio,video" },
              },
              {
                type: "appStoreReviewDetails",
                id: "rd-gate",
                attributes: {
                  demoAccountRequired: true,
                  demoAccountName: "reviewer@example.com",
                  demoAccountPassword: demoPassword,
                },
              },
            ],
          },
        };
      }
      if (call.method === "GET" && call.url.includes("/appInfos")) {
        return {
          body: {
            data: [{ type: "appInfos", id: "info-1" }],
            included: [
              {
                type: "appInfoLocalizations",
                id: "il-1",
                attributes: { locale: "en-US", name: "ClipCraft Studio", subtitle: "4K Capture" },
              },
            ],
          },
        };
      }
      if (call.method === "GET" && call.url.includes("/promotedPurchases")) {
        return {
          body: {
            data: [
              { type: "promotedPurchases", id: "promo-draft", attributes: { state: promoState } },
            ],
          },
        };
      }
      if (call.method === "GET" && call.url.includes("/appScreenshotSets")) {
        return {
          body: {
            data: [{ type: "appScreenshotSets", id: "set-1" }],
            included: [
              {
                type: "appScreenshots",
                id: "ss-pending",
                attributes: {
                  fileName: "hero.png",
                  assetDeliveryState: { state: screenshotState },
                },
              },
            ],
          },
        };
      }
      if (call.method === "GET" && call.url.includes("/v1/builds/b-ok")) {
        return {
          body: {
            data: {
              type: "builds",
              id: "b-ok",
              attributes: {
                processingState: "VALID",
                expired: false,
                usesNonExemptEncryption: false,
              },
            },
            included: [
              { type: "buildBundles", id: "bb-1", attributes: { minimumOsVersion: "15.0" } },
            ],
          },
        };
      }
      if (call.method === "POST" && call.url.endsWith("/v1/reviewSubmissions")) {
        return { status: 201, body: { data: { id: "sub-441" } } };
      }
      if (call.method === "POST" && call.url.endsWith("/v1/reviewSubmissionItems")) {
        return { status: 201, body: { data: { id: "item-sub-441" } } };
      }
      return {
        status: 200,
        body: { data: { id: "sub-441", attributes: { state: "WAITING_FOR_REVIEW" } } },
      };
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

    // All 3 new pre-submission gate blockers fire simultaneously!
    await expect(
      submit.handler(
        { versionId: "ver-gate", confirm: true, reason: "Expect 3 blockers" },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(
      /demoAccountRequired=true[\s\S]*Promoted IAP[\s\S]*hero\.png[\s\S]*AWAITING_UPLOAD/,
    );

    // Resolve all 3 blockers and bundle an API 4.4.1 subscriptionVersion
    demoPassword = "valid-review-password";
    promoState = "APPROVED";
    screenshotState = "COMPLETE";
    const ok = await submit.handler(
      {
        versionId: "ver-gate",
        subscriptionVersionIds: ["subver-441"],
        confirm: true,
        reason: "Submit v1.1.0 with subscriptionVersion",
      },
      context,
      noopProgress,
    );
    expect((ok.structuredContent as { submissionId: string }).submissionId).toBe("sub-441");
    expect(
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.url.endsWith("/v1/reviewSubmissionItems") &&
          Boolean(
            (c.body as { data: { relationships: { subscriptionVersion?: unknown } } }).data
              .relationships.subscriptionVersion,
          ),
      ),
    ).toBe(true);
  });
});
