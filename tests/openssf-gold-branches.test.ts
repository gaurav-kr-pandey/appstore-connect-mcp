import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AscTokenManager } from "../src/auth/jwt.js";
import { AscHttpClient } from "../src/client/http.js";
import {
  checkKeyFilePermissions,
  expandHome,
  loadConfig,
  normalizePrivateKeyPem,
  parseToolsets,
} from "../src/config.js";
import { normalizeLocalPack } from "../src/domains/audit.js";
import { narrowPricePointsByAmount } from "../src/domains/iap.js";
import { PolicyConfigSchema } from "../src/policy/config.js";
import {
  requireExplicitAck,
  requireWriteConfirm,
  WriteAuditLogger,
} from "../src/security/write-gate.js";
import { createAppStoreConnectServer } from "../src/server.js";
import { ToolRegistry } from "../src/tools/registry.js";
import {
  type ProgressReporter,
  type RegisteredToolSpec,
  resolveAppId,
} from "../src/tools/types.js";
import { executeUploadOperations, pollAssetDeliveryState } from "../src/upload/chunked-uploader.js";
import {
  computeFileChecksums,
  inspectImageFile,
  inspectVideoFile,
} from "../src/upload/media-inspector.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "asc-gold-cov-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function buildPng(width: number, height: number, colorType = 2, extraAncillary = false): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = colorType;
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const chunks = [sig, Buffer.concat([ihdrLen, Buffer.from("IHDR"), ihdrData, Buffer.alloc(4)])];
  if (extraAncillary) {
    const physLen = Buffer.alloc(4);
    physLen.writeUInt32BE(9, 0);
    chunks.push(Buffer.concat([physLen, Buffer.from("pHYs"), Buffer.alloc(9), Buffer.alloc(4)]));
  }
  chunks.push(Buffer.concat([Buffer.alloc(4), Buffer.from("IEND"), Buffer.alloc(4)]));
  return Buffer.concat(chunks);
}

function buildMp4(durationSeconds: number, use64BitBox = false): Buffer {
  const ftyp = Buffer.alloc(16);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write("ftypmp42", 4, "ascii");

  const mvhdPayload = Buffer.alloc(28);
  mvhdPayload[0] = 0;
  mvhdPayload.writeUInt32BE(1000, 12);
  mvhdPayload.writeUInt32BE(Math.round(durationSeconds * 1000), 16);

  if (use64BitBox) {
    const hdr64 = Buffer.alloc(16);
    hdr64.writeUInt32BE(1, 0); // size32 === 1 -> 64-bit box size
    hdr64.write("mvhd", 4, "ascii");
    hdr64.writeBigUInt64BE(BigInt(16 + mvhdPayload.length), 8);
    const tailZeroBox = Buffer.alloc(8);
    tailZeroBox.writeUInt32BE(0, 0); // size32 === 0 -> extends to EOF
    tailZeroBox.write("free", 4, "ascii");
    return Buffer.concat([ftyp, hdr64, mvhdPayload, tailZeroBox]);
  }

  const mvhd = Buffer.alloc(8 + mvhdPayload.length);
  mvhd.writeUInt32BE(mvhd.length, 0);
  mvhd.write("mvhd", 4, "ascii");
  mvhdPayload.copy(mvhd, 8);
  return Buffer.concat([ftyp, mvhd]);
}

const noopProgress: ProgressReporter = {
  async report() {},
};

describe("OpenSSF Gold Coverage: In-Memory MCP Protocol, Primitives, Config, API & Edge Branches", () => {
  it("exercises InMemoryTransport resources, all 5 prompts (with and without args), progress notifications, and errorResult formatting", async () => {
    const dir = makeTempDir();
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    // 1. Server WITHOUT credentials -> calling live tool triggers CREDENTIALS_NOT_CONFIGURED AscApiError via ToolRegistry
    const unauthApp = createAppStoreConnectServer({
      config: loadConfig({ ASC_TOOLSETS: "all", ASC_AUDIT_LOG_PATH: join(dir, "a1.jsonl") }),
    });
    const [clientTransport1, serverTransport1] = InMemoryTransport.createLinkedPair();
    const client1 = new Client({ name: "inmem-unauth", version: "1.0.0" });
    await Promise.all([
      unauthApp.server.connect(serverTransport1),
      client1.connect(clientTransport1),
    ]);

    try {
      const resources = await client1.listResources();
      expect(resources.resources).toHaveLength(2);
      const r1 = await client1.readResource({ uri: "asc://policy/guidelines" });
      expect(JSON.stringify(r1)).toContain("Guideline 5.2.5");
      const r2 = await client1.readResource({ uri: "asc://spec/info" });
      expect(JSON.stringify(r2)).toContain("appleApiAdvisories");

      // Call all 5 prompts both WITHOUT arguments and WITH full arguments
      const promptNames = [
        "pre-release-audit",
        "aso-localization-review",
        "launch-cutover-plan",
        "customer-review-triage",
        "rejection-triage",
      ] as const;
      for (const name of promptNames) {
        const noArgs = await client1.getPrompt({ name, arguments: {} });
        expect(noArgs.messages[0]?.role).toBe("user");
      }
      await client1.getPrompt({
        name: "pre-release-audit",
        arguments: { appId: "123", platform: "MAC_OS" },
      });
      await client1.getPrompt({
        name: "launch-cutover-plan",
        arguments: { appId: "123", versionString: "1.2.0" },
      });
      await client1.getPrompt({
        name: "customer-review-triage",
        arguments: { appId: "123", maxRating: "3" },
      });

      // Live API call without credentials hits getClient() -> AscApiError -> errorResult(AscApiError)
      const unauthCall = await client1.callTool({ name: "asc_list_apps", arguments: {} });
      expect(unauthCall.isError).toBe(true);
      expect(JSON.stringify(unauthCall)).toContain("CREDENTIALS_NOT_CONFIGURED");

      // Missing file call hits generic Error -> errorResult(Error)
      const badFileCall = await client1.callTool({
        name: "asc_lint_metadata",
        arguments: { filePath: join(dir, "does-not-exist.json") },
      });
      expect(badFileCall.isError).toBe(true);
    } finally {
      await client1.close();
      await unauthApp.server.close();
    }

    // 2. Server WITH credentials & mock client -> verifies lazy getClient() + MCP progress notifications in ToolRegistry
    const credConfig = loadConfig({
      ASC_ISSUER_ID: "00000000-0000-4000-8000-000000000001",
      ASC_KEY_ID: "INMEMKEY01",
      ASC_PRIVATE_KEY: Buffer.from(pem, "utf8").toString("base64"),
      ASC_TOOLSETS: "all",
      ASC_DEFAULT_APP_ID: "1234567890",
      ASC_AUDIT_LOG_PATH: join(dir, "a2.jsonl"),
    });
    const lazyApp = createAppStoreConnectServer({ config: credConfig });
    expect(lazyApp.context.getClient()).toBeInstanceOf(AscHttpClient);
    expect(lazyApp.context.getClient()).toBe(lazyApp.context.getClient()); // cached lazy instance

    if (!credConfig.credentials) throw new Error("Expected credentials");
    const tm = new AscTokenManager(credConfig.credentials);
    const mockClient = new AscHttpClient(tm, {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      sleepImpl: async () => {},
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                type: "builds",
                id: "b-1",
                attributes: {
                  version: "10",
                  processingState: "VALID",
                  usesNonExemptEncryption: false,
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch,
    });

    const authedApp = createAppStoreConnectServer({ config: credConfig, client: mockClient });
    const [clientTransport2, serverTransport2] = InMemoryTransport.createLinkedPair();
    const client2 = new Client({ name: "inmem-authed", version: "1.0.0" });
    await Promise.all([
      authedApp.server.connect(serverTransport2),
      client2.connect(clientTransport2),
    ]);
    try {
      const progressReceived: number[] = [];
      const resWithProgress = await client2.callTool(
        {
          name: "asc_wait_for_build",
          arguments: {
            version: "1.0.2",
            buildNumber: "10",
            intervalSeconds: 2,
            timeoutSeconds: 15,
          },
        },
        undefined,
        {
          onprogress(p) {
            progressReceived.push(p.progress);
          },
        },
      );
      expect(resWithProgress.isError).toBeFalsy();
      expect(progressReceived.length).toBeGreaterThanOrEqual(1);

      // Also call without progressToken
      const resNoProgress = await client2.callTool({
        name: "asc_wait_for_build",
        arguments: { version: "1.0.2", buildNumber: "10", intervalSeconds: 2, timeoutSeconds: 15 },
      });
      expect(resNoProgress.isError).toBeFalsy();
    } finally {
      await client2.close();
      await authedApp.server.close();
    }

    // 3. ToolRegistry invariant: read-only tool with destructiveHint=true throws
    const reg = new ToolRegistry();
    const badReadOnlySpec: RegisteredToolSpec = {
      name: "bad_ro_destructive",
      toolset: "audit",
      isWrite: false,
      description: "Invalid read-only destructive tool.",
      annotations: {
        title: "Invalid",
        readOnlyHint: true,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {},
      async handler() {
        return { content: [{ type: "text", text: "x" }] };
      },
    };
    expect(() =>
      reg.registerAll(
        new McpServer({ name: "t", version: "1.0.0" }),
        [badReadOnlySpec],
        unauthApp.context,
      ),
    ).toThrow(/read-only tool cannot set destructiveHint=true/);

    // 4. resolveAppId throws MISSING_APP_ID when no appId / defaultAppId / defaultBundleId exists
    await expect(resolveAppId(undefined, unauthApp.context)).rejects.toThrow(/Missing 'appId'/);
  });

  it("covers config.ts branches (expandHome, PEM normalization, file permissions, toolset parsing, env bounds)", () => {
    const dir = makeTempDir();
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    expect(expandHome("~")).toBe(homedir());
    expect(expandHome("~/nested/key.p8")).toBe(join(homedir(), "nested/key.p8"));

    expect(normalizePrivateKeyPem(pem.replace(/\n/g, "\\n"))).toContain("BEGIN PRIVATE KEY");
    expect(normalizePrivateKeyPem(Buffer.from(pem, "utf8").toString("base64"))).toContain(
      "BEGIN PRIVATE KEY",
    );
    expect(() => normalizePrivateKeyPem("not-a-valid-key")).toThrow(/Invalid ASC_PRIVATE_KEY/);

    expect(parseToolsets("")).toContain("audit");
    expect(parseToolsets("all").size).toBe(10);
    expect(parseToolsets("audit, pricing")).toEqual(new Set(["audit", "pricing"]));
    expect(() => parseToolsets("audit,unknown_set")).toThrow(/Unknown ASC_TOOLSETS/);

    const missingKeyCfg = loadConfig({
      ASC_ISSUER_ID: "00000000-0000-4000-8000-000000000001",
      ASC_KEY_ID: "TESTKEY123",
      ASC_PRIVATE_KEY_PATH: join(dir, "missing.p8"),
      ASC_MAX_RESPONSE_CHARS: "not-a-number",
      ASC_READ_ONLY: "yes",
    });
    expect(missingKeyCfg.credentials).toBeNull();
    expect(missingKeyCfg.credentialsError).toMatch(/not found/);
    expect(missingKeyCfg.maxResponseChars).toBe(80_000);
    expect(missingKeyCfg.readOnly).toBe(true);

    const outOfRangeChars = loadConfig({ ASC_MAX_RESPONSE_CHARS: "100" });
    expect(outOfRangeChars.maxResponseChars).toBe(80_000);
    const validChars = loadConfig({ ASC_MAX_RESPONSE_CHARS: "45000" });
    expect(validChars.maxResponseChars).toBe(45_000);

    const keyFile = join(dir, "AuthKey_TESTKEY123.p8");
    writeFileSync(keyFile, pem, { mode: 0o644 });
    chmodSync(keyFile, 0o644);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      if (process.platform !== "win32") {
        expect(checkKeyFilePermissions(keyFile)).toMatch(/chmod 600/);
      }
      const warnCfg = loadConfig({
        ASC_ISSUER_ID: "00000000-0000-4000-8000-000000000001",
        ASC_KEY_ID: "TESTKEY123",
        ASC_PRIVATE_KEY_PATH: keyFile,
        ASC_POLICY_CONFIG_PATH: join(dir, ".asc-policy.json"),
      });
      expect(warnCfg.credentials?.privateKeySource).toBe("file");
      if (process.platform !== "win32") {
        expect(warnCfg.credentials?.keyPermissionsWarning).toMatch(/chmod 600/);
      }
    } finally {
      warnSpy.mockRestore();
    }

    const badPemFile = join(dir, "AuthKey_0000000000.p8");
    writeFileSync(badPemFile, "corrupt-key-material", { mode: 0o600 });
    chmodSync(badPemFile, 0o600);
    const badFileCfg = loadConfig({
      ASC_ISSUER_ID: "00000000-0000-4000-8000-000000000001",
      ASC_KEY_ID: "0000000000",
      ASC_PRIVATE_KEY_PATH: badPemFile,
    });
    expect(badFileCfg.credentials).toBeNull();
    expect(badFileCfg.credentialsError).toMatch(/Invalid ASC_PRIVATE_KEY/);
  });

  it("covers OpenAPI escape hatch (api.ts) error, pagination, allowUnknown, and mutate failure branches", async () => {
    const dir = makeTempDir();
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const tm = new AscTokenManager({
      issuerId: "00000000-0000-4000-8000-000000000011",
      keyId: "APITEST001",
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      privateKeySource: "env",
    });

    const client = new AscHttpClient(tm, {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      sleepImpl: async () => {},
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        if ((init?.method ?? "GET") === "POST" && u.pathname === "/v1/nominations") {
          return new Response(JSON.stringify({ errors: [{ title: "Boom" }] }), { status: 500 });
        }
        return new Response(
          JSON.stringify({
            data: [
              { type: "apps", id: "1" },
              { type: "apps", id: "2" },
            ],
            included: [{ type: "appInfos", id: "inc-1" }],
            links: { next: "https://api.appstoreconnect.apple.com/v1/apps?cursor=next" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const { registry, context } = createAppStoreConnectServer({
      config: loadConfig({
        ASC_TOOLSETS: "api",
        ASC_AUDIT_LOG_PATH: join(dir, "api-audit.jsonl"),
      }),
      client,
    });
    const byName = (n: string) => {
      const s = registry.getRegisteredSpecs().find((x) => x.name === n);
      if (!s) throw new Error(`Missing ${n}`);
      return s;
    };

    await expect(
      byName("asc_api_describe").handler(
        { method: "GET", path: "/v1/notAnAppleEndpoint" },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/not found in Apple OpenAPI index/);

    await expect(byName("asc_api_get").handler({}, context, noopProgress)).rejects.toThrow(
      /Provide exactly one/,
    );
    await expect(
      byName("asc_api_get").handler(
        { path: "/v1/apps", cursor: "https://api.appstoreconnect.apple.com/v1/apps?cursor=1" },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/Provide exactly one/);

    await expect(
      byName("asc_api_get").handler({ path: "/v1/brandNewFutureEndpoint" }, context, noopProgress),
    ).rejects.toThrow(/Unknown GET operation/);

    const unknownAllowed = await byName("asc_api_get").handler(
      { path: "/v1/brandNewFutureEndpoint", allowUnknown: true },
      context,
      noopProgress,
    );
    expect(unknownAllowed.isError).toBeFalsy();

    const paged = await byName("asc_api_get").handler(
      { path: "/v1/apps", paginate: true, maxItems: 1 },
      context,
      noopProgress,
    );
    expect((paged.structuredContent as { truncatedBy: string }).truncatedBy).toBe("maxItems");

    await expect(
      byName("asc_api_mutate").handler(
        { method: "POST", path: "/v1/unknownWriteEndpoint", dryRun: true },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/Unknown POST operation/);

    const dryNoReason = await byName("asc_api_mutate").handler(
      { method: "POST", path: "/v1/unknownWriteEndpoint", allowUnknown: true, dryRun: true },
      context,
      noopProgress,
    );
    expect(
      (dryNoReason.structuredContent as { matchedOperationId: string }).matchedOperationId,
    ).toBe("(allowUnknown)");

    await expect(
      byName("asc_api_mutate").handler(
        {
          method: "POST",
          path: "/v1/nominations",
          body: { data: { type: "nominations" } },
          confirm: true,
          reason: "Trigger 500 error audit branch",
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow();
  });

  it("covers media-inspector, chunked-uploader, and write-gate negative & boundary branches", async () => {
    const dir = makeTempDir();

    // write-gate branches
    expect(() => requireWriteConfirm({ confirm: true, reason: "ab" })).toThrow(
      /at least 3 characters/,
    );
    expect(() => requireExplicitAck(false, "ackFlag", "bad things")).toThrow(/ackFlag: true/);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Point audit logger at an existing directory path as filePath so openSync('a') fails cleanly
      const unwritableLogger = new WriteAuditLogger(dir);
      unwritableLogger.log({
        tool: "test",
        method: "POST",
        path: "/v1/test",
        dryRun: true,
        reason: "test",
        outcome: "dry_run",
      });
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }

    // media-inspector image negative & ancillary branches
    expect(() => inspectImageFile(join(dir, "missing.png"))).toThrow(/Image file not found/);
    const tinyImg = join(dir, "tiny.png");
    writeFileSync(tinyImg, Buffer.from("too-short"));
    expect(() => inspectImageFile(tinyImg)).toThrow(/too small/);

    const badPngChunk = join(dir, "bad-ihdr.png");
    const badPngBuf = buildPng(100, 100);
    badPngBuf.write("XXXX", 12, "ascii");
    writeFileSync(badPngChunk, badPngBuf);
    expect(() => inspectImageFile(badPngChunk)).toThrow(/expected IHDR/);

    const grayAlphaPng = join(dir, "gray-alpha.png");
    writeFileSync(grayAlphaPng, buildPng(100, 100, 4));
    expect(inspectImageFile(grayAlphaPng).hasAlpha).toBe(true);

    const ancillaryPng = join(dir, "ancillary.png");
    writeFileSync(ancillaryPng, buildPng(200, 100, 2, true));
    expect(inspectImageFile(ancillaryPng)).toMatchObject({
      width: 200,
      height: 100,
      hasAlpha: false,
    });

    const badJpeg = join(dir, "no-sof.jpg");
    const badJpegBuf = Buffer.alloc(30, 0x00);
    badJpegBuf[0] = 0xff;
    badJpegBuf[1] = 0xd8; // SOI
    badJpegBuf[2] = 0xff;
    badJpegBuf[3] = 0xe0; // APP0 (non-SOF)
    badJpegBuf.writeUInt16BE(8, 4);
    badJpegBuf[12] = 0xff;
    badJpegBuf[13] = 0xd9; // EOI
    writeFileSync(badJpeg, badJpegBuf);
    expect(() => inspectImageFile(badJpeg)).toThrow(/Could not locate JPEG SOF/);

    const gifFile = join(dir, "anim.gif");
    writeFileSync(gifFile, Buffer.alloc(32, 0x47));
    expect(() => inspectImageFile(gifFile)).toThrow(/Unsupported image format/);

    // media-inspector video & checksum negative + 64-bit box branches
    expect(() => inspectVideoFile(join(dir, "missing.mp4"))).toThrow(/Video file not found/);
    const tinyVid = join(dir, "tiny.mp4");
    writeFileSync(tinyVid, Buffer.alloc(12));
    expect(() => inspectVideoFile(tinyVid)).toThrow(/too small/);

    const badFtyp = join(dir, "bad.mp4");
    writeFileSync(badFtyp, Buffer.alloc(48, 0x41));
    expect(() => inspectVideoFile(badFtyp)).toThrow(/missing ISO BMFF 'ftyp'/);

    const box64Vid = join(dir, "box64.mp4");
    writeFileSync(box64Vid, buildMp4(18, true));
    expect(inspectVideoFile(box64Vid).durationSeconds).toBe(18);

    await expect(computeFileChecksums(join(dir, "nope.bin"))).rejects.toThrow(/File not found/);
    const emptyBin = join(dir, "empty.bin");
    writeFileSync(emptyBin, Buffer.alloc(0));
    await expect(computeFileChecksums(emptyBin)).rejects.toThrow(/File is empty/);

    // chunked-uploader error & poll branches
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const tm = new AscTokenManager({
      issuerId: "00000000-0000-4000-8000-000000000012",
      keyId: "UPLOADTST1",
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      privateKeySource: "env",
    });

    let pollMode: "missing" | "complete_with_err" | "failed" | "processing" = "missing";
    const pollClient = new AscHttpClient(tm, {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      sleepImpl: async () => {},
      fetchImpl: (async () => {
        if (pollMode === "missing") return new Response(JSON.stringify({}), { status: 200 });
        if (pollMode === "complete_with_err") {
          return new Response(
            JSON.stringify({
              data: {
                id: "a1",
                attributes: {
                  assetDeliveryState: { state: "COMPLETE", errors: [{ code: "BAD_COLOR" }] },
                },
              },
            }),
            { status: 200 },
          );
        }
        if (pollMode === "failed") {
          return new Response(
            JSON.stringify({
              data: {
                id: "a1",
                attributes: {
                  assetDeliveryState: { state: "FAILED", errors: [{ code: "INVALID_DIM" }] },
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              id: "a1",
              attributes: { assetDeliveryState: { state: "AWAITING_UPLOAD" } },
            },
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });

    await expect(
      executeUploadOperations({ client: pollClient, filePath: ancillaryPng, uploadOperations: [] }),
    ).rejects.toThrow(/zero uploadOperations/);

    await expect(
      executeUploadOperations({
        client: pollClient,
        filePath: ancillaryPng,
        uploadOperations: [{ method: "POST", url: "https://u.example/1", offset: 0, length: 4 }],
      }),
    ).rejects.toThrow(/Unsupported Apple uploadOperation HTTP method/);

    await expect(
      executeUploadOperations({
        client: pollClient,
        filePath: ancillaryPng,
        uploadOperations: [
          { method: "PUT", url: "https://u.example/1", offset: 999_999, length: 10 },
        ],
      }),
    ).rejects.toThrow(/Unexpected EOF/);

    await expect(
      pollAssetDeliveryState({
        client: pollClient,
        getPath: "/v1/appScreenshots/a1",
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/Resource not found/);

    pollMode = "complete_with_err";
    await expect(
      pollAssetDeliveryState({
        client: pollClient,
        getPath: "/v1/appScreenshots/a1",
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/COMPLETE with Apple validation errors/);

    pollMode = "failed";
    await expect(
      pollAssetDeliveryState({
        client: pollClient,
        getPath: "/v1/appScreenshots/a1",
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/processing FAILED/);

    pollMode = "processing";
    await expect(
      pollAssetDeliveryState({
        client: pollClient,
        getPath: "/v1/appScreenshots/a1",
        timeoutSeconds: 0.001,
        intervalSeconds: 0.01,
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/Timed out waiting/);
  });

  it("executes dryRun previews across all 37 write tools + validation branches in growth, media, doctor, and reviews", async () => {
    const dir = makeTempDir();
    const rgbPng = join(dir, "shot.png");
    const previewMp4 = join(dir, "preview.mp4");
    const pkgFile = join(dir, "app.pkg");
    writeFileSync(rgbPng, buildPng(2880, 1800, 2));
    writeFileSync(previewMp4, buildMp4(20));
    writeFileSync(pkgFile, Buffer.from("0123456789ABCDEF"));

    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const cfg = loadConfig({
      ASC_ISSUER_ID: "00000000-0000-4000-8000-000000000055",
      ASC_KEY_ID: "DRYALLKEY1",
      ASC_PRIVATE_KEY: pem,
      ASC_TOOLSETS: "all",
      ASC_DEFAULT_APP_ID: "1234567890",
      ASC_VENDOR_NUMBER: "88001122",
      ASC_AUDIT_LOG_PATH: join(dir, "dry-all.jsonl"),
    });
    if (!cfg.credentials) throw new Error("Expected credentials");
    const tm = new AscTokenManager(cfg.credentials);

    let previewDeliveryState = "COMPLETE";
    const client = new AscHttpClient(tm, {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      sleepImpl: async () => {},
      fetchImpl: (async (input: string | URL) => {
        const p = new URL(String(input)).pathname;
        if (p === "/v1/apps") {
          return new Response(JSON.stringify({ data: [{ type: "apps", id: "1234567890" }] }), {
            status: 200,
          });
        }
        if (p.includes("/appInfos")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "appInfos",
                  id: "info-1",
                  relationships: { ageRatingDeclaration: { data: { id: "age-1" } } },
                },
              ],
              included: [
                {
                  type: "appInfoLocalizations",
                  id: "il-1",
                  attributes: { locale: "en-US", name: "ClipCraft", subtitle: "4K Studio" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p.endsWith("/appScreenshotSets")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "appScreenshotSets",
                  id: "ss-set-1",
                  attributes: { screenshotDisplayType: "APP_DESKTOP" },
                  relationships: {
                    appScreenshots: { data: [{ type: "appScreenshots", id: "ss-1" }] },
                  },
                },
              ],
              included: [
                {
                  type: "appScreenshots",
                  id: "ss-1",
                  attributes: {
                    fileName: "s1.png",
                    assetDeliveryState: { state: "COMPLETE", errors: [] },
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p.endsWith("/appPreviewSets")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "appPreviewSets",
                  id: "pv-set-1",
                  attributes: { previewType: "DESKTOP" },
                  relationships: {
                    appPreviews: { data: [{ type: "appPreviews", id: "prev-1" }] },
                  },
                },
              ],
              included: [
                {
                  type: "appPreviews",
                  id: "prev-1",
                  attributes: {
                    fileName: "p1.mov",
                    mimeType: "video/quicktime",
                    previewFrameTimeCode: "00:00:02:00",
                    assetDeliveryState: { state: "COMPLETE", errors: [] },
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p.startsWith("/v1/appPreviews/")) {
          return new Response(
            JSON.stringify({
              data: {
                type: "appPreviews",
                id: "prev-1",
                attributes: { assetDeliveryState: { state: previewDeliveryState } },
              },
            }),
            { status: 200 },
          );
        }
        if (p.startsWith("/v1/builds/")) {
          return new Response(
            JSON.stringify({
              data: {
                type: "builds",
                id: "b-1",
                attributes: {
                  version: "100",
                  processingState: "VALID",
                  expired: false,
                  usesNonExemptEncryption: false,
                },
              },
              included: [
                { type: "buildBundles", id: "bb-1", attributes: { minimumOsVersion: "15.0" } },
              ],
            }),
            { status: 200 },
          );
        }
        if (p === "/v1/builds") {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        if (p.startsWith("/v1/appStoreVersions/")) {
          return new Response(
            JSON.stringify({
              data: {
                type: "appStoreVersions",
                id: "ver-1",
                attributes: {
                  versionString: "1.0.5",
                  platform: "MAC_OS",
                  appVersionState: "PENDING_DEVELOPER_RELEASE",
                },
                relationships: { build: { data: { type: "builds", id: "b-1" } } },
              },
              included: [
                {
                  type: "appStoreVersionLocalizations",
                  id: "vl-1",
                  attributes: { locale: "en-US", keywords: "studio,video" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p.startsWith("/v2/inAppPurchases/")) {
          return new Response(
            JSON.stringify({
              data: {
                type: "inAppPurchases",
                id: "iap-1",
                attributes: { state: "APPROVED", familySharable: false },
                relationships: {
                  inAppPurchaseAvailability: { data: { id: "av-1" } },
                },
              },
            }),
            { status: 200 },
          );
        }
        if (p.startsWith("/v1/reviewSubmissions/")) {
          return new Response(
            JSON.stringify({
              data: { id: "sub-1", attributes: { state: "WAITING_FOR_REVIEW" } },
              included: [{ type: "reviewSubmissionItems", id: "i-1" }],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const { registry, context } = createAppStoreConnectServer({
      config: cfg,
      policy: PolicyConfigSchema.parse({ minOsVersionFloor: "15.0" }),
      client,
    });
    const byName = (n: string) => {
      const s = registry.getRegisteredSpecs().find((x) => x.name === n);
      if (!s) throw new Error(`Missing tool ${n}`);
      return s;
    };

    // Healthy asc_doctor with live network check + asc_list_media with previewSets
    const docHealthy = await byName("asc_doctor").handler(
      { skipNetworkCheck: false },
      context,
      noopProgress,
    );
    expect((docHealthy.structuredContent as { healthy: boolean }).healthy).toBe(true);

    const mediaBoth = await byName("asc_list_media").handler(
      { versionLocalizationId: "vl-1" },
      context,
      noopProgress,
    );
    expect((mediaBoth.structuredContent as { previewSets: unknown[] }).previewSets).toHaveLength(1);

    // Media & Growth validation branches
    await expect(
      byName("asc_upload_media_asset").handler(
        {
          versionLocalizationId: "vl-1",
          assetKind: "screenshot",
          displayType: "APP_DESKTOP",
          filePath: rgbPng,
          expectedWidth: 1280,
          dryRun: true,
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/expectedWidth/);

    await expect(
      byName("asc_upload_media_asset").handler(
        {
          versionLocalizationId: "vl-1",
          assetKind: "screenshot",
          displayType: "APP_DESKTOP",
          filePath: rgbPng,
          expectedHeight: 800,
          dryRun: true,
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/expectedHeight/);

    await expect(
      byName("asc_replace_media_slot").handler(
        {
          versionLocalizationId: "vl-1",
          assetKind: "screenshot",
          displayType: "APP_DESKTOP",
          replaceAssetId: "missing-slot",
          filePath: rgbPng,
          dryRun: true,
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/was not found/);

    previewDeliveryState = "AWAITING_UPLOAD";
    await expect(
      byName("asc_set_preview_poster_frame").handler(
        { previewId: "prev-1", previewFrameTimeCode: "00:00:03:00", dryRun: true },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/Wait until assetDeliveryState reaches COMPLETE/);
    previewDeliveryState = "COMPLETE";

    await expect(
      byName("asc_reply_customer_review").handler({ dryRun: true }, context, noopProgress),
    ).rejects.toThrow(/Provide both 'reviewId' and 'responseBody'/);

    await expect(
      byName("asc_update_accessibility_declaration").handler(
        { supportsVoiceover: true, dryRun: true },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/requires 'deviceFamily'/);

    // Execute dryRun: true across every single write tool in the 37-write-tool catalog!
    const dryCases: Array<[string, Record<string, unknown>]> = [
      [
        "asc_update_app_info",
        {
          primaryCategoryId: "Photo & Video",
          secondaryCategoryId: null,
          contentRightsDeclaration: "DOES_NOT_USE_THIRD_PARTY_CONTENT",
          ageRatingAttributes: { gambling: false },
          localizations: [{ locale: "en-US", name: "ClipCraft", subtitle: "4K Studio" }],
        },
      ],
      ["asc_update_app_tag_visibility", { tagId: "tag-1", visibleInAppStore: false }],
      ["asc_create_version", { platform: "MAC_OS", versionString: "1.0.6" }],
      ["asc_attach_build", { versionId: "ver-1", buildId: "b-1" }],
      [
        "asc_sync_version_localizations",
        { versionId: "ver-1", locales: [{ locale: "en-US", keywords: "new,kw" }] },
      ],
      ["asc_update_review_details", { versionId: "ver-1", clearDemoCredentials: true }],
      [
        "asc_upload_build",
        { filePath: pkgFile, platform: "MAC_OS", version: "1.0.6", buildNumber: "200" },
      ],
      [
        "asc_update_testflight_metadata",
        { betaAppLocalization: { locale: "en-US", description: "Dry run beta" } },
      ],
      ["asc_upsert_beta_group", { name: "Beta QA" }],
      ["asc_add_beta_tester", { email: "qa@example.com", betaGroupIds: ["bg-1"] }],
      ["asc_remove_beta_tester", { testerId: "t-1", betaGroupIds: ["bg-1"] }],
      ["asc_assign_build_to_beta_group", { buildId: "b-1", betaGroupIds: ["bg-1"] }],
      ["asc_expire_build", { buildId: "b-1" }],
      [
        "asc_upload_media_asset",
        {
          versionLocalizationId: "vl-1",
          assetKind: "preview",
          displayType: "DESKTOP",
          filePath: previewMp4,
          previewFrameTimeCode: "00:00:02:00",
        },
      ],
      [
        "asc_replace_media_slot",
        {
          versionLocalizationId: "vl-1",
          assetKind: "preview",
          displayType: "DESKTOP",
          replaceAssetId: "prev-1",
          filePath: previewMp4,
        },
      ],
      [
        "asc_reorder_media",
        { assetKind: "preview", setId: "pv-set-1", orderedAssetIds: ["prev-1"] },
      ],
      ["asc_delete_media_asset", { assetKind: "preview", assetId: "prev-1" }],
      [
        "asc_set_preview_poster_frame",
        { previewId: "prev-1", previewFrameTimeCode: "00:00:04:00" },
      ],
      [
        "asc_create_iap",
        { name: "Pro", productId: "com.example.pro", inAppPurchaseType: "NON_CONSUMABLE" },
      ],
      ["asc_update_iap", { iapId: "iap-1", reviewNote: "Dry run" }],
      [
        "asc_upsert_iap_localization",
        { iapId: "iap-1", locale: "en-US", name: "Pro", description: "Pro unlock" },
      ],
      ["asc_set_iap_availability", { iapId: "iap-1", territoryIds: ["USA"] }],
      [
        "asc_set_iap_price_schedule",
        {
          iapId: "iap-1",
          manualPrices: [{ pricePointId: "pp-1" }],
          acknowledgeReplacesAll: true,
        },
      ],
      ["asc_upload_iap_review_screenshot", { iapId: "iap-1", filePath: rgbPng }],
      ["asc_enable_iap_family_sharing", { iapId: "iap-1", acknowledgeIrreversible: true }],
      ["asc_upsert_promoted_iap", { inAppPurchaseId: "iap-1", visibleForAllUsers: true }],
      ["asc_delete_promoted_iap", { promotedPurchaseId: "promo-1" }],
      [
        "asc_update_app_price_schedule",
        { manualPrices: [{ pricePointId: "pp-0" }], acknowledgeReplacesAll: true },
      ],
      ["asc_create_and_submit_review", { versionId: "ver-1" }],
      ["asc_cancel_review_submission", { submissionId: "sub-1", acknowledgeWithdrawsReview: true }],
      ["asc_release_version", { versionId: "ver-1", acknowledgeIrreversible: true }],
      ["asc_set_phased_release", { versionId: "ver-1", action: "start" }],
      ["asc_set_phased_release", { versionId: "ver-1", action: "delete", phasedReleaseId: "pr-1" }],
      [
        "asc_execute_launch_cutover",
        {
          versionId: "ver-1",
          enableFamilySharingIapIds: ["iap-1"],
          appPriceCutover: { pricePointId: "pp-0", expectedCustomerPrice: "0" },
          releaseMode: "manual",
          acknowledgeIrreversible: true,
        },
      ],
      ["asc_reply_customer_review", { reviewId: "rev-1", responseBody: "Thanks!" }],
      ["asc_reply_customer_review", { deleteResponseId: "resp-1" }],
      [
        "asc_update_accessibility_declaration",
        { deviceFamily: "MAC", supportsDarkInterface: true },
      ],
      [
        "asc_upsert_nomination",
        {
          nominationId: "nom-existing-1",
          name: "2.0 Pitch",
          type: "APP_ENHANCEMENTS",
          description: "Major update",
          publishStartDate: "2027-02-01",
          publishEndDate: "2027-02-28",
          submitted: true,
          deviceFamilies: ["MAC"],
          locales: ["en-US"],
          notes: "Editorial note",
        },
      ],
      [
        "asc_api_mutate",
        {
          method: "PATCH",
          path: "/v1/appTags/tag-1",
          body: { data: { type: "appTags", id: "tag-1" } },
        },
      ],
    ];

    for (const [toolName, toolArgs] of dryCases) {
      const res = await byName(toolName).handler(
        { ...toolArgs, dryRun: true },
        context,
        noopProgress,
      );
      expect(res.isError, `${toolName} dryRun should succeed`).toBeFalsy();
      expect((res.structuredContent as { dryRun: boolean }).dryRun).toBe(true);
    }
  });

  it("covers remaining domain edge, update-vs-create, and diagnostic branches to satisfy >=80% OpenSSF Gold branch threshold", async () => {
    const dir = makeTempDir();
    const alphaPng = join(dir, "alpha.png");
    const previewMp4 = join(dir, "prev20.mp4");
    writeFileSync(alphaPng, buildPng(1024, 1024, 6));
    writeFileSync(previewMp4, buildMp4(20));

    // 1. normalizeLocalPack shapes & narrowPricePointsByAmount without nearAmount
    expect(normalizeLocalPack([{ locale: "en-US", name: "App" }])).toHaveLength(1);
    expect(normalizeLocalPack({ locale: "en-US", name: "App" })).toHaveLength(1);
    expect(() => normalizeLocalPack(42)).toThrow(/Unsupported local metadata/);
    expect(
      narrowPricePointsByAmount(
        [
          { id: "2", customerPrice: 9.99 },
          { id: "1", customerPrice: 0 },
        ],
        undefined,
        5,
      ).map((p) => p.id),
    ).toEqual(["1", "2"]);

    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const keyFile = join(dir, "AuthKey_TESTKEY123.p8");
    writeFileSync(keyFile, pem, { mode: 0o644 });
    chmodSync(keyFile, 0o644);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cfg = loadConfig({
      ASC_ISSUER_ID: "00000000-0000-4000-8000-000000000088",
      ASC_KEY_ID: "TESTKEY123",
      ASC_PRIVATE_KEY_PATH: keyFile,
      ASC_TOOLSETS: "all",
      ASC_DEFAULT_APP_ID: "1234567890",
      ASC_AUDIT_LOG_PATH: join(dir, "edge-audit.jsonl"),
    });
    warnSpy.mockRestore();

    let mode:
      | "healthy_all"
      | "app_reject"
      | "ambiguous_builds"
      | "invalid_build"
      | "no_builds"
      | "processing_build"
      | "empty_appinfos"
      | "full_previews_reorder_fail" = "healthy_all";

    if (!cfg.credentials) throw new Error("Expected credentials");
    const tm = new AscTokenManager(cfg.credentials);
    const client = new AscHttpClient(tm, {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      sleepImpl: async () => {},
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        const p = u.pathname;
        const m = (init?.method ?? "GET").toUpperCase();

        if (u.hostname === "uploads.apple.example") {
          return new Response(null, { status: 200 });
        }

        if (p === "/v1/apps" && mode === "app_reject") {
          return new Response(JSON.stringify({ errors: [{ title: "Down" }] }), { status: 503 });
        }
        if (p === "/v1/apps/1234567890" && mode === "app_reject") {
          return new Response(JSON.stringify({ errors: [{ title: "Not found" }] }), {
            status: 404,
          });
        }
        if (p === "/v1/apps/1234567890") {
          return new Response(
            JSON.stringify({
              data: {
                type: "apps",
                id: "1234567890",
                attributes: {
                  name: "CleanApp",
                  bundleId: "com.example.clean",
                  primaryLocale: "en-US",
                },
              },
            }),
            { status: 200 },
          );
        }
        if (p.endsWith("/appInfos")) {
          if (mode === "empty_appinfos") {
            return new Response(JSON.stringify({ data: [] }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "appInfos",
                  id: "info-1",
                  relationships: {
                    primaryCategory: { data: { id: "PHOTO_AND_VIDEO" } },
                    secondaryCategory: { data: { id: "PRODUCTIVITY" } },
                    ageRatingDeclaration: { data: { id: "age-1" } },
                  },
                },
              ],
              included: [
                {
                  type: "appInfoLocalizations",
                  id: "il-en",
                  attributes: { locale: "en-US", name: "CleanApp", subtitle: "Studio Capture" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p === "/v1/apps/1234567890/appStoreVersions") {
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "appStoreVersions",
                  id: "v-1",
                  attributes: {
                    versionString: "1.0.0",
                    platform: "MAC_OS",
                    appVersionState: "WAITING_FOR_REVIEW",
                    releaseType: "MANUAL",
                  },
                  relationships: { build: { data: { id: "b-inc" } } },
                },
                {
                  type: "appStoreVersions",
                  id: "v-2",
                  attributes: {
                    versionString: "0.9.0",
                    platform: "MAC_OS",
                    appStoreState: "READY_FOR_SALE",
                  },
                  relationships: { build: { data: { id: "b-uninc" } } },
                },
                {
                  type: "appStoreVersions",
                  id: "v-3",
                  attributes: {
                    versionString: "0.8.0",
                    platform: "MAC_OS",
                    appVersionState: "PREPARE_FOR_SUBMISSION",
                  },
                },
              ],
              included: [
                {
                  type: "builds",
                  id: "b-inc",
                  attributes: {
                    version: "10",
                    processingState: "VALID",
                    usesNonExemptEncryption: false,
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p === "/v1/appStoreVersions/v-missing") {
          return new Response(JSON.stringify({}), { status: 200 });
        }
        if (p === "/v1/appStoreVersions/v-full") {
          return new Response(
            JSON.stringify({
              data: {
                type: "appStoreVersions",
                id: "v-full",
                attributes: {
                  versionString: "1.0.0",
                  platform: "MAC_OS",
                  appVersionState: "READY_FOR_SALE",
                },
              },
              included: [
                {
                  type: "builds",
                  id: "b-1",
                  attributes: {
                    version: "10",
                    processingState: "VALID",
                    usesNonExemptEncryption: false,
                    expired: false,
                  },
                },
                {
                  type: "appStoreVersionPhasedReleases",
                  id: "pr-1",
                  attributes: { phasedReleaseState: "ACTIVE", currentDayNumber: 2 },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p === "/v1/builds") {
          if (mode === "ambiguous_builds") {
            return new Response(JSON.stringify({ data: [{ id: "b1" }, { id: "b2" }] }), {
              status: 200,
            });
          }
          if (mode === "invalid_build") {
            return new Response(
              JSON.stringify({ data: [{ id: "b1", attributes: { processingState: "INVALID" } }] }),
              { status: 200 },
            );
          }
          if (mode === "no_builds") {
            return new Response(JSON.stringify({ data: [] }), { status: 200 });
          }
          if (mode === "processing_build") {
            return new Response(
              JSON.stringify({
                data: [{ id: "b1", attributes: { processingState: "PROCESSING" } }],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "builds",
                  id: "b1",
                  attributes: {
                    version: "10",
                    processingState: "VALID",
                    minOsVersion: "14.0",
                    usesNonExemptEncryption: false,
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p.endsWith("/inAppPurchasesV2")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "inAppPurchases",
                  id: "iap-1",
                  attributes: { name: "Pro", productId: "com.clean.pro", state: "APPROVED" },
                  relationships: { promotedPurchase: { data: { id: "promo-draft" } } },
                },
              ],
              included: [
                {
                  type: "promotedPurchases",
                  id: "promo-draft",
                  attributes: { state: "MISSING_METADATA" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p === "/v2/inAppPurchases/iap-missing") {
          return new Response(JSON.stringify({}), { status: 200 });
        }
        if (p === "/v2/inAppPurchases/iap-already-family") {
          return new Response(
            JSON.stringify({
              data: {
                id: "iap-already-family",
                attributes: { state: "APPROVED", familySharable: true },
              },
            }),
            { status: 200 },
          );
        }
        if (p === "/v2/inAppPurchases/iap-ready") {
          return new Response(
            JSON.stringify({
              data: {
                type: "inAppPurchases",
                id: "iap-ready",
                attributes: {
                  name: "Pro",
                  productId: "com.clean.pro",
                  state: "APPROVED",
                  familySharable: true,
                },
                relationships: {
                  inAppPurchaseLocalizations: { data: [{ id: "l1" }] },
                  inAppPurchaseAvailability: { data: { id: "av1" } },
                  iapPriceSchedule: { data: { id: "ps1" } },
                  appStoreReviewScreenshot: { data: { id: "ss1" } },
                  promotedPurchase: { data: { id: "pr1" } },
                  versions: { data: [{ id: "v441" }] },
                },
              },
              included: [
                {
                  type: "inAppPurchaseLocalizations",
                  id: "l1",
                  attributes: { locale: "en-US", name: "Pro", description: "Pro unlock" },
                },
                { type: "inAppPurchaseVersions", id: "v441" },
                {
                  type: "inAppPurchaseAvailabilities",
                  id: "av1",
                  attributes: { availableInNewTerritories: true },
                },
                { type: "inAppPurchasePriceSchedules", id: "ps1" },
                {
                  type: "inAppPurchaseAppStoreReviewScreenshots",
                  id: "ss1",
                  attributes: { assetDeliveryState: { state: "COMPLETE", errors: [] } },
                },
                { type: "promotedPurchases", id: "pr1", attributes: { state: "APPROVED" } },
              ],
            }),
            { status: 200 },
          );
        }
        if (p.endsWith("/inAppPurchaseLocalizations")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "inAppPurchaseLocalizations",
                  id: "iapl-en",
                  attributes: { locale: "en-US" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p === "/v1/territories") {
          return new Response(
            JSON.stringify({
              data: [
                { type: "territories", id: "USA" },
                { type: "territories", id: "GBR" },
              ],
            }),
            { status: 200 },
          );
        }
        if (p.endsWith("/betaAppLocalizations")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "betaAppLocalizations",
                  id: "bal-en",
                  attributes: { locale: "en-US", description: "" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p.endsWith("/betaAppReviewDetail")) {
          if (mode === "empty_appinfos") {
            return new Response(JSON.stringify({}), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              data: {
                type: "betaAppReviewDetails",
                id: "brd-1",
                attributes: { demoAccountRequired: false, demoAccountName: "stale-beta-user" },
              },
            }),
            { status: 200 },
          );
        }
        if (p.endsWith("/betaBuildLocalizations")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "betaBuildLocalizations",
                  id: "bbl-en",
                  attributes: { locale: "en-US", whatsNew: "Old" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p.endsWith("/appPreviewSets") && m === "GET") {
          if (mode === "full_previews_reorder_fail") {
            return new Response(
              JSON.stringify({
                data: [
                  {
                    type: "appPreviewSets",
                    id: "pvs-full",
                    attributes: { previewType: "DESKTOP" },
                    relationships: {
                      appPreviews: { data: [{ id: "p1" }, { id: "p2" }] },
                    },
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        if (p === "/v1/appPreviews" && m === "POST") {
          return new Response(
            JSON.stringify({
              data: {
                id: "prev-new",
                attributes: {
                  uploadOperations: [
                    { url: "https://uploads.apple.example/p", offset: 0, length: 44 },
                  ],
                },
              },
            }),
            { status: 201 },
          );
        }
        if (p === "/v1/appPreviews/prev-new" && m === "GET") {
          return new Response(
            JSON.stringify({
              data: {
                id: "prev-new",
                attributes: { assetDeliveryState: { state: "COMPLETE", errors: [] } },
              },
            }),
            { status: 200 },
          );
        }
        if (
          p.includes("/relationships/appPreviews") &&
          m === "PATCH" &&
          mode === "full_previews_reorder_fail"
        ) {
          return new Response(JSON.stringify({ errors: [{ title: "Conflict" }] }), { status: 409 });
        }
        if (m === "DELETE") {
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ data: { id: "created-1" } }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const { registry, context } = createAppStoreConnectServer({
      config: cfg,
      policy: PolicyConfigSchema.parse({ minOsVersionFloor: "15.0" }),
      client,
    });
    context.policyWarning = "Custom policy warning for doctor test";
    const byName = (n: string) => {
      const s = registry.getRegisteredSpecs().find((x) => x.name === n);
      if (!s) throw new Error(`Missing ${n}`);
      return s;
    };

    // Audit & doctor branches
    await expect(byName("asc_lint_metadata").handler({}, context, noopProgress)).rejects.toThrow(
      /Provide either 'locales'/,
    );
    await byName("asc_get_app_audit").handler({}, context, noopProgress);

    mode = "app_reject";
    const docFailNet = await byName("asc_doctor").handler(
      { skipNetworkCheck: false },
      context,
      noopProgress,
    );
    expect((docFailNet.structuredContent as { healthy: boolean }).healthy).toBe(false);
    await expect(byName("asc_get_app_audit").handler({}, context, noopProgress)).rejects.toThrow();
    mode = "healthy_all";

    // Versions read branches
    const vList = await byName("asc_list_versions").handler({}, context, noopProgress);
    expect((vList.structuredContent as { count: number }).count).toBe(3);
    const vFull = await byName("asc_get_version_details").handler(
      { versionId: "v-full" },
      context,
      noopProgress,
    );
    expect((vFull.structuredContent as { phasedRelease: unknown }).phasedRelease).toBeTruthy();
    await expect(
      byName("asc_get_version_details").handler({ versionId: "v-missing" }, context, noopProgress),
    ).rejects.toThrow(/not found/);

    // TestFlight wait_for_build error branches
    mode = "ambiguous_builds";
    await expect(
      byName("asc_wait_for_build").handler(
        { version: "1.0", buildNumber: "1", timeoutSeconds: 5, intervalSeconds: 2 },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/Ambiguous build match/);

    mode = "invalid_build";
    await expect(
      byName("asc_wait_for_build").handler(
        { version: "1.0", buildNumber: "1", timeoutSeconds: 5, intervalSeconds: 2 },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/terminal state 'INVALID'/);

    mode = "no_builds";
    await expect(
      byName("asc_wait_for_build").handler(
        { version: "1.0", buildNumber: "1", timeoutSeconds: 1, intervalSeconds: 2 },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/Timed out waiting for Apple to index/);

    mode = "processing_build";
    await expect(
      byName("asc_wait_for_build").handler(
        { version: "1.0", buildNumber: "1", timeoutSeconds: 1, intervalSeconds: 2 },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/Timed out waiting for build/);
    mode = "healthy_all";

    // Pricing write branches (missing baseline startDate + inflight warning + scheduled endDate)
    await expect(
      byName("asc_update_app_price_schedule").handler(
        {
          manualPrices: [{ pricePointId: "pp-1", startDate: "2027-01-01" }],
          dryRun: true,
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/omit startDate/);

    const priceWarnRes = await byName("asc_update_app_price_schedule").handler(
      {
        manualPrices: [
          { pricePointId: "pp-0" },
          { pricePointId: "pp-1", startDate: "2027-01-01", endDate: "2027-02-01" },
        ],
        acknowledgeReplacesAll: true,
        confirm: true,
        reason: "Scheduled promo price",
      },
      context,
      noopProgress,
    );
    expect((priceWarnRes.structuredContent as { inflightWarning: string }).inflightWarning).toMatch(
      /WAITING_FOR_REVIEW/,
    );

    // IAP readiness ready=true + IAP write branches
    const readyDiag = await byName("asc_diagnose_iap_readiness").handler(
      { iapId: "iap-ready" },
      context,
      noopProgress,
    );
    expect((readyDiag.structuredContent as { readyToBundle: boolean }).readyToBundle).toBe(true);

    const c = { confirm: true, reason: "Branch coverage verification" };
    await byName("asc_upsert_iap_localization").handler(
      { iapId: "iap-ready", locale: "en-US", name: "Pro", description: "Updated existing", ...c },
      context,
      noopProgress,
    );
    await byName("asc_set_iap_availability").handler(
      { iapId: "iap-ready", allTerritories: true, availableInNewTerritories: false, ...c },
      context,
      noopProgress,
    );
    await expect(
      byName("asc_set_iap_availability").handler(
        { iapId: "iap-ready", ...c },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/territoryIds/);

    await expect(
      byName("asc_set_iap_price_schedule").handler(
        {
          iapId: "iap-ready",
          manualPrices: [{ pricePointId: "ipp-1", startDate: "2027-01-01" }],
          acknowledgeReplacesAll: true,
          ...c,
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/omit startDate/);

    await byName("asc_set_iap_price_schedule").handler(
      {
        iapId: "iap-ready",
        manualPrices: [
          { pricePointId: "ipp-0" },
          { pricePointId: "ipp-1", startDate: "2027-01-01", endDate: "2027-02-01" },
        ],
        acknowledgeReplacesAll: true,
        ...c,
      },
      context,
      noopProgress,
    );

    await expect(
      byName("asc_upload_iap_review_screenshot").handler(
        { iapId: "iap-ready", filePath: alphaPng, ...c },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/alpha channel/);

    const alreadyFam = await byName("asc_enable_iap_family_sharing").handler(
      { iapId: "iap-already-family", acknowledgeIrreversible: true, ...c },
      context,
      noopProgress,
    );
    expect((alreadyFam.structuredContent as { alreadyEnabled: boolean }).alreadyEnabled).toBe(true);
    await expect(
      byName("asc_enable_iap_family_sharing").handler(
        { iapId: "iap-missing", acknowledgeIrreversible: true, ...c },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/not found/);

    await byName("asc_upsert_promoted_iap").handler(
      { promotedPurchaseId: "promo-1", visibleForAllUsers: false, enabled: false, ...c },
      context,
      noopProgress,
    );
    await expect(
      byName("asc_upsert_promoted_iap").handler(
        { visibleForAllUsers: true, ...c },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/inAppPurchaseId/);

    // TestFlight write update-existing & full-delete branches
    await expect(
      byName("asc_update_testflight_metadata").handler({ ...c }, context, noopProgress),
    ).rejects.toThrow(/Provide at least one/);

    await byName("asc_update_testflight_metadata").handler(
      {
        betaAppLocalization: {
          locale: "en-US",
          description: "Updated",
          feedbackEmail: "qa@example.com",
          marketingUrl: "https://example.com",
          privacyPolicyUrl: "https://example.com/privacy",
        },
        betaBuildNotes: { buildId: "b1", locale: "en-US", whatsNew: "Updated notes" },
        ...c,
      },
      context,
      noopProgress,
    );
    await byName("asc_upsert_beta_group").handler(
      {
        groupId: "bg-1",
        name: "Renamed Group",
        publicLinkEnabled: true,
        publicLinkLimitEnabled: true,
        publicLinkLimit: 100,
        feedbackEnabled: true,
        ...c,
      },
      context,
      noopProgress,
    );
    await byName("asc_upsert_beta_group").handler(
      {
        name: "Internal Team",
        isInternalGroup: true,
        hasAccessToAllBuilds: true,
        ...c,
      },
      context,
      noopProgress,
    );
    await byName("asc_remove_beta_tester").handler(
      { testerId: "tester-del", ...c },
      context,
      noopProgress,
    );
    await byName("asc_remove_beta_tester").handler(
      { testerId: "tester-del", dryRun: true },
      context,
      noopProgress,
    );

    // Media write: create missing previewSet + replace slot reorder recovery error
    await byName("asc_upload_media_asset").handler(
      {
        versionLocalizationId: "vl-1",
        assetKind: "preview",
        displayType: "DESKTOP",
        filePath: previewMp4,
        previewFrameTimeCode: "00:00:03:00",
        ...c,
      },
      context,
      noopProgress,
    );

    mode = "full_previews_reorder_fail";
    await expect(
      byName("asc_replace_media_slot").handler(
        {
          versionLocalizationId: "vl-1",
          assetKind: "preview",
          displayType: "DESKTOP",
          replaceAssetId: "p1",
          filePath: previewMp4,
          ...c,
        },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/recover with asc_reorder_media/);

    // Apps write: empty appInfos & new locale POST + ageRating PATCH
    mode = "empty_appinfos";
    await expect(
      byName("asc_update_app_info").handler(
        { primaryCategoryId: "VIDEO", ...c },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/No App Info record found/);
    await expect(
      byName("asc_update_testflight_metadata").handler(
        { betaReviewDetail: { contactFirstName: "Jane" }, ...c },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/No Beta App Review Detail found/);

    mode = "healthy_all";
    await byName("asc_update_app_info").handler(
      {
        secondaryCategoryId: "PRODUCTIVITY",
        contentRightsDeclaration: "USES_THIRD_PARTY_CONTENT",
        ageRatingAttributes: { gambling: false },
        localizations: [
          {
            locale: "fr-FR",
            name: "CleanApp",
            subtitle: "Capture Studio",
            privacyPolicyUrl: "https://example.com/fr/privacy",
          },
        ],
        ...c,
      },
      context,
      noopProgress,
    );

    // Versions-write, Apps-read, Pricing-read & TestFlight-read remaining branches
    await byName("asc_create_version").handler(
      {
        platform: "MAC_OS",
        versionString: "1.2.0",
        releaseType: "SCHEDULED",
        copyright: "2026 CleanApp",
        earliestReleaseDate: "2027-03-01T00:00:00Z",
        ...c,
      },
      context,
      noopProgress,
    );
    await byName("asc_attach_build").handler(
      { versionId: "v-1", buildId: null, dryRun: true },
      context,
      noopProgress,
    );
    await byName("asc_attach_build").handler(
      { versionId: "v-1", buildId: null, ...c },
      context,
      noopProgress,
    );
    await expect(
      byName("asc_sync_version_localizations").handler(
        { versionId: "v-1", ...c },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/Provide either non-empty/);
    await expect(
      byName("asc_sync_version_localizations").handler(
        { versionId: "v-1", filePath: join(dir, "nope.json"), ...c },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/Metadata file not found/);
    await expect(
      byName("asc_update_review_details").handler(
        { versionId: "v-1", ...c },
        context,
        noopProgress,
      ),
    ).rejects.toThrow(/No App Review Detail fields specified/);

    // Dedicated client for partial/rejected read surfaces, build attach states, and locale update
    const packFile = join(dir, "pack.json");
    writeFileSync(
      packFile,
      JSON.stringify([{ locale: "en-US", keywords: "updated,keywords", description: "New desc" }]),
    );
    const partialClient = new AscHttpClient(tm, {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      maxGetRetries: 1,
      sleepImpl: async () => {},
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const p = new URL(String(input)).pathname;
        const m = (init?.method ?? "GET").toUpperCase();
        if (
          p.endsWith("/appTags") ||
          p.endsWith("/searchKeywords") ||
          p.endsWith("/appPriceSchedule") ||
          p.endsWith("/appAvailabilityV2") ||
          p.endsWith("/manualPrices")
        ) {
          return new Response(JSON.stringify({ errors: [{ title: "Forbidden" }] }), {
            status: 403,
          });
        }
        if (p === "/v1/bundleIds") {
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "bundleIds",
                  id: "bid-ok",
                  attributes: { identifier: "com.clean", name: "Clean", platform: "MAC_OS" },
                  relationships: { profiles: { data: [{ id: "p-ok" }] } },
                },
              ],
              included: [
                {
                  type: "profiles",
                  id: "p-ok",
                  attributes: {
                    name: "Active Profile",
                    profileState: "ACTIVE",
                    expirationDate: "2030-01-01T00:00:00Z",
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p === "/v1/certificates") {
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "certificates",
                  id: "c-exp",
                  attributes: {
                    name: "Expired Cert",
                    certificateType: "MAC_APP_DISTRIBUTION",
                    expirationDate: "2020-01-01T00:00:00Z",
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p.endsWith("/appPricePoints")) {
          return new Response(
            JSON.stringify({
              data: [
                { type: "appPricePoints", id: "pp-no-proc", attributes: { customerPrice: "4.99" } },
              ],
            }),
            { status: 200 },
          );
        }
        if (p === "/v1/builds") {
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "builds",
                  id: "b-rich",
                  attributes: {
                    version: "42",
                    processingState: "VALID",
                    usesNonExemptEncryption: false,
                  },
                  relationships: {
                    preReleaseVersion: { data: { id: "prv-1" } },
                    buildBetaDetail: { data: { id: "bbd-1" } },
                    buildBundles: { data: [{ id: "bb-1" }] },
                  },
                },
              ],
              included: [
                {
                  type: "preReleaseVersions",
                  id: "prv-1",
                  attributes: { version: "2.0.0", platform: "MAC_OS" },
                },
                {
                  type: "buildBetaDetails",
                  id: "bbd-1",
                  attributes: {
                    internalBuildState: "IN_BETA_TESTING",
                    externalBuildState: "READY_FOR_BETA_TESTING",
                  },
                },
                {
                  type: "buildBundles",
                  id: "bb-1",
                  attributes: {
                    bundleId: "com.clean",
                    minimumOsVersion: "15.0",
                    includesSymbols: true,
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (p === "/v1/builds/b-missing") return new Response(JSON.stringify({}), { status: 200 });
        if (p === "/v1/builds/b-proc") {
          return new Response(
            JSON.stringify({
              data: { id: "b-proc", attributes: { processingState: "PROCESSING" } },
            }),
            { status: 200 },
          );
        }
        if (p === "/v1/builds/b-exp") {
          return new Response(
            JSON.stringify({
              data: { id: "b-exp", attributes: { processingState: "VALID", expired: true } },
            }),
            { status: 200 },
          );
        }
        if (p === "/v1/builds/b-highos") {
          return new Response(
            JSON.stringify({
              data: {
                id: "b-highos",
                attributes: { processingState: "VALID", expired: false, minOsVersion: "26.0" },
              },
            }),
            { status: 200 },
          );
        }
        if (p.endsWith("/appStoreVersionLocalizations") && m === "GET") {
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: "appStoreVersionLocalizations",
                  id: "vl-en",
                  attributes: { locale: "en-US", keywords: "old", description: "Old desc" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ data: { id: "ok" } }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const partialApp = createAppStoreConnectServer({
      config: cfg,
      policy: PolicyConfigSchema.parse({ minOsVersionFloor: "15.0" }),
      client: partialClient,
    });
    const pTool = (n: string) => {
      const s = partialApp.registry.getRegisteredSpecs().find((x) => x.name === n);
      if (!s) throw new Error(`Missing ${n}`);
      return s;
    };

    const asoDegraded = await pTool("asc_get_aso_catalog").handler(
      { includeCategories: false },
      partialApp.context,
      noopProgress,
    );
    expect((asoDegraded.structuredContent as { categories: unknown[] }).categories).toEqual([]);

    const sigExp = await pTool("asc_get_signing_inventory").handler(
      {},
      partialApp.context,
      noopProgress,
    );
    expect((sigExp.structuredContent as { warnings: string[] }).warnings[0]).toMatch(/has EXPIRED/);

    const priceDegraded = await pTool("asc_get_pricing_and_availability").handler(
      {},
      partialApp.context,
      noopProgress,
    );
    expect((priceDegraded.structuredContent as { availability: unknown }).availability).toBeNull();

    await pTool("asc_list_app_price_points").handler({}, partialApp.context, noopProgress);
    await pTool("asc_list_builds").handler({}, partialApp.context, noopProgress);

    await expect(
      pTool("asc_attach_build").handler(
        { versionId: "v-1", buildId: "b-missing", ...c },
        partialApp.context,
        noopProgress,
      ),
    ).rejects.toThrow(/not found/);
    await expect(
      pTool("asc_attach_build").handler(
        { versionId: "v-1", buildId: "b-proc", ...c },
        partialApp.context,
        noopProgress,
      ),
    ).rejects.toThrow(/must be 'VALID'/);
    await expect(
      pTool("asc_attach_build").handler(
        { versionId: "v-1", buildId: "b-exp", ...c },
        partialApp.context,
        noopProgress,
      ),
    ).rejects.toThrow(/is expired/);
    await pTool("asc_attach_build").handler(
      { versionId: "v-1", buildId: "b-highos", allowMinOsExceedsFloor: true, ...c },
      partialApp.context,
      noopProgress,
    );

    const syncUpdated = await pTool("asc_sync_version_localizations").handler(
      { versionId: "v-1", filePath: packFile, ...c },
      partialApp.context,
      noopProgress,
    );
    expect((syncUpdated.structuredContent as { updated: string[] }).updated).toEqual(["en-US"]);

    // Cover asc_api_search in-process + asc_get_asset_specs singleton response + asc_diagnose_iap_readiness missing screenshot/desc
    const searchOut = await pTool("asc_api_search").handler(
      { query: "nominations", method: "POST", limit: 5 },
      partialApp.context,
      noopProgress,
    );
    expect((searchOut.structuredContent as { count: number }).count).toBeGreaterThan(0);

    const singletonMediaClient = new AscHttpClient(tm, {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: true,
      sleepImpl: async () => {},
      fetchImpl: (async (input: string | URL) => {
        const p = new URL(String(input)).pathname;
        if (p === "/v1/appAssetLibraryRefData") {
          return new Response(
            JSON.stringify({
              data: {
                type: "appAssetLibraryRefData",
                id: "singleton-ref",
                attributes: { imageSpecs: [{ width: 2880 }] },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              type: "inAppPurchases",
              id: "iap-partial",
              attributes: { name: "Half", productId: "com.half", state: "MISSING_METADATA" },
            },
            included: [
              {
                type: "inAppPurchaseLocalizations",
                id: "l-half",
                attributes: { locale: "en-US", name: "Half" }, // missing description!
              },
            ],
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });
    const singletonApp = createAppStoreConnectServer({
      config: cfg,
      client: singletonMediaClient,
    });
    const sTool = (n: string) => {
      const found = singletonApp.registry.getRegisteredSpecs().find((x) => x.name === n);
      if (!found) throw new Error(`Missing ${n}`);
      return found;
    };
    const specsAll = await sTool("asc_get_asset_specs").handler(
      {},
      singletonApp.context,
      noopProgress,
    );
    expect((specsAll.structuredContent as { count: number }).count).toBe(1);
    const halfIap = await sTool("asc_diagnose_iap_readiness").handler(
      { iapId: "iap-partial" },
      singletonApp.context,
      noopProgress,
    );
    expect((halfIap.structuredContent as { readyToBundle: boolean }).readyToBundle).toBe(false);
  });
});
