import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it, vi } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_ENTRY = resolve(ROOT, "dist/index.js");
const PKG_VERSION = (
  JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")) as { version: string }
).version;
// These cases spawn one or more Node processes; leave headroom when CI is busy.
vi.setConfig({ testTimeout: 20_000 });

const activeClients: Client[] = [];

afterEach(async () => {
  while (activeClients.length > 0) {
    const c = activeClients.pop();
    if (c) {
      await c.close().catch(() => {});
    }
  }
});

async function connectStdioServer(envOverrides: Record<string, string> = {}): Promise<Client> {
  expect(existsSync(DIST_ENTRY)).toBe(true);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_ENTRY],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      ...envOverrides,
    },
    stderr: "pipe",
  });

  const client = new Client({
    name: "asc-mcp-protocol-test-client",
    version: "1.0.0",
  });
  await client.connect(transport);
  activeClients.push(client);
  return client;
}

describe("MCP STDIO Protocol End-to-End (compiled dist/index.js)", () => {
  it("completes clean JSON-RPC handshake, lists tools/resources/prompts, and executes offline tools", async () => {
    const client = await connectStdioServer({
      ASC_TOOLSETS: "all",
      ASC_READ_ONLY: "1",
    });

    // 1. Tools: ASC_READ_ONLY=1 + ASC_TOOLSETS=all -> 35 read-only tools, ZERO write tools
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(35);
    expect(tools.some((t) => t.name === "asc_api_mutate")).toBe(false);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
      expect(t.annotations?.destructiveHint).toBe(false);
    }

    // 2. Resources: asc://policy/guidelines and asc://spec/info
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toContain("asc://policy/guidelines");
    expect(uris).toContain("asc://spec/info");

    const specRes = await client.readResource({ uri: "asc://spec/info" });
    const specText =
      "text" in (specRes.contents[0] ?? {}) ? (specRes.contents[0] as { text: string }).text : "{}";
    const specJson = JSON.parse(specText) as {
      specVersion: string;
      operationCount: number;
      readOnlyMode: boolean;
    };
    expect(specJson.specVersion).toMatch(/^4\./);
    expect(specJson.operationCount).toBeGreaterThan(1300);
    expect(specJson.readOnlyMode).toBe(true);

    const policyRes = await client.readResource({ uri: "asc://policy/guidelines" });
    const policyText =
      "text" in (policyRes.contents[0] ?? {})
        ? (policyRes.contents[0] as { text: string }).text
        : "{}";
    const policyJson = JSON.parse(policyText) as {
      fieldLimits: { keywords: number };
      enforcedGuidelines: unknown[];
    };
    expect(policyJson.fieldLimits.keywords).toBe(100);
    expect(policyJson.enforcedGuidelines.length).toBeGreaterThanOrEqual(4);

    // 3. Prompts: all 5 workflow slash commands
    const { prompts } = await client.listPrompts();
    const allPromptNames = [
      "pre-release-audit",
      "aso-localization-review",
      "launch-cutover-plan",
      "customer-review-triage",
      "rejection-triage",
    ] as const;
    expect(prompts.map((p) => p.name)).toEqual(expect.arrayContaining([...allPromptNames]));
    for (const pName of allPromptNames) {
      const promptResult = await client.getPrompt({
        name: pName,
        arguments: { appId: "1234567890" },
      });
      expect(promptResult.messages[0]?.role).toBe("user");
    }

    // 4. Call offline policy linter over real STDIO JSON-RPC
    const lintRes = await client.callTool({
      name: "asc_lint_metadata",
      arguments: {
        locales: [
          {
            locale: "en-US",
            name: "DemoApp for Mac",
            subtitle: "Free $9.99 Recorder",
          },
        ],
      },
    });
    expect(lintRes.isError).toBeFalsy();
    const blocks = lintRes.content as Array<{ type: string; text: string }>;
    expect(blocks[0]?.text).toMatch(/FAILED/);
    const lintJson = lintRes.structuredContent as {
      passed: boolean;
      errorCount: number;
    };
    expect(lintJson.passed).toBe(false);
    expect(lintJson.errorCount).toBeGreaterThanOrEqual(2);

    // 5. Call OpenAPI search over real STDIO JSON-RPC
    const searchRes = await client.callTool({
      name: "asc_api_search",
      arguments: { query: "accessibilityDeclarations", method: "GET" },
    });
    expect(searchRes.isError).toBeFalsy();
    const searchJson = searchRes.structuredContent as { count: number };
    expect(searchJson.count).toBeGreaterThan(0);
  });

  it("keeps a rejected macOS release distinct from a valid TestFlight build", async () => {
    const appId = "1234567890";
    const requests: Array<{ method?: string; path: string; platform: string | null }> = [];
    const fixture = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const { pathname } = url;
      requests.push({
        method: req.method,
        path: pathname,
        platform: url.searchParams.get("filter[preReleaseVersion.platform]"),
      });
      res.setHeader("Content-Type", "application/json");
      if (req.method !== "GET" || !req.headers.authorization?.startsWith("Bearer ")) {
        res
          .writeHead(401)
          .end(JSON.stringify({ errors: [{ status: "401", code: "UNAUTHORIZED" }] }));
        return;
      }
      if (pathname.endsWith("/accessibilityDeclarations")) {
        res.writeHead(403).end(JSON.stringify({ errors: [{ status: "403", code: "FORBIDDEN" }] }));
        return;
      }

      let data: unknown = [];
      if (pathname === `/v1/apps/${appId}`) {
        data = {
          type: "apps",
          id: appId,
          attributes: { name: "Demo Recorder", bundleId: "com.example.recorder" },
        };
      } else if (pathname.endsWith("/appStoreVersions")) {
        data = [
          {
            type: "appStoreVersions",
            id: "version-fixture",
            attributes: {
              versionString: "2.0.0",
              platform: "MAC_OS",
              appVersionState: "REJECTED",
              releaseType: "MANUAL",
            },
          },
        ];
      } else if (pathname === "/v1/builds") {
        data = [
          {
            type: "builds",
            id: "build-fixture",
            attributes: {
              version: "200",
              processingState: "VALID",
              usesNonExemptEncryption: false,
            },
          },
        ];
      } else if (pathname.endsWith("/reviewSubmissions")) {
        data = [
          {
            type: "reviewSubmissions",
            id: "review-fixture",
            attributes: { state: "UNRESOLVED_ISSUES" },
          },
        ];
      }
      res.end(JSON.stringify({ data }));
    });

    try {
      fixture.listen(0, "127.0.0.1");
      await once(fixture, "listening");
      const address = fixture.address();
      if (!address || typeof address === "string") throw new Error("Expected a fixture TCP port");
      const { privateKey } = generateKeyPairSync("ec", {
        namedCurve: "P-256",
        privateKeyEncoding: { format: "pem", type: "pkcs8" },
        publicKeyEncoding: { format: "pem", type: "spki" },
      });
      const client = await connectStdioServer({
        ASC_READ_ONLY: "1",
        ASC_BASE_URL: `http://127.0.0.1:${address.port}`,
        ASC_ISSUER_ID: "00000000-0000-0000-0000-000000000000",
        ASC_KEY_ID: "TESTKEY123",
        ASC_PRIVATE_KEY: privateKey,
      });
      const audit = await client.callTool({
        name: "asc_get_app_audit",
        arguments: { appId, platform: "MAC_OS" },
      });
      expect(audit.isError).toBeFalsy();
      expect(audit.structuredContent).toMatchObject({
        latestVersion: { state: "REJECTED", platform: "MAC_OS" },
        latestBuild: { processingState: "VALID" },
        latestReviewSubmission: { state: "UNRESOLVED_ISSUES" },
        unavailableSections: ["Accessibility"],
        accessibilityDeclarationCount: null,
        findings: expect.arrayContaining([
          expect.objectContaining({ severity: "action_needed", area: "App Review" }),
          expect.objectContaining({
            severity: "warning",
            area: "Accessibility",
            message: expect.stringContaining("unverified"),
          }),
        ]),
      });
      const builds = await client.callTool({
        name: "asc_list_builds",
        arguments: { appId, processingState: "VALID" },
      });
      expect(builds.isError).toBeFalsy();
      expect(builds.structuredContent).toMatchObject({
        count: 1,
        builds: [{ processingState: "VALID" }],
      });
      expect(requests).toContainEqual({ method: "GET", path: "/v1/builds", platform: "MAC_OS" });
      expect(requests.every(({ method }) => method === "GET")).toBe(true);
    } finally {
      fixture.closeAllConnections();
      if (fixture.listening) await new Promise<void>((resolve) => fixture.close(() => resolve()));
    }
  });

  it("exposes 39 default tools and all 76 tools when ASC_TOOLSETS=all without ASC_READ_ONLY", async () => {
    const defaultClient = await connectStdioServer({});
    const { tools: defaultTools } = await defaultClient.listTools();
    expect(defaultTools).toHaveLength(39);

    const allClient = await connectStdioServer({ ASC_TOOLSETS: "all" });
    const { tools: allTools } = await allClient.listTools();
    expect(allTools).toHaveLength(76);

    const mutate = allTools.find((t) => t.name === "asc_api_mutate");
    expect(mutate?.annotations?.readOnlyHint).toBe(false);
    expect(mutate?.annotations?.destructiveHint).toBe(true);

    const cutover = allTools.find((t) => t.name === "asc_execute_launch_cutover");
    expect(cutover?.annotations?.readOnlyHint).toBe(false);
    expect(cutover?.annotations?.destructiveHint).toBe(true);
  });

  it("executes CLI --version, --help, doctor, and interactive init end-to-end", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "asc-cli-e2e-"));
    const fakeHome = join(tmp, "user home");
    const rawKey = join(tmp, "AuthKey_TESTKEY123.p8");
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    writeFileSync(rawKey, privateKey.export({ type: "pkcs8", format: "pem" }).toString());

    const fixture = createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (!req.headers.authorization?.startsWith("Bearer ")) {
        res.writeHead(401).end(JSON.stringify({ errors: [{ status: "401" }] }));
        return;
      }
      res.end(JSON.stringify({ data: [{ type: "apps", id: "1234567890" }] }));
    });

    const promptEndings = ["file: ", "]: ", "page): ", "skip): ", "[Y/n]: "];
    const runBin = (args: string[], envExtra: Record<string, string>, stdinAnswers?: string[]) =>
      new Promise<{ code: number | null; out: string; err: string }>((res, rej) => {
        const child = spawn(process.execPath, [DIST_ENTRY, ...args], {
          env: { PATH: process.env.PATH ?? "", HOME: fakeHome, ...envExtra },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        let idx = 0;
        child.stdout.on("data", (d) => {
          out += d.toString();
          while (stdinAnswers && idx < stdinAnswers.length) {
            const expectedSuffix = promptEndings[idx];
            if (!expectedSuffix || !out.endsWith(expectedSuffix)) break;
            child.stdin.write(stdinAnswers[idx++]);
          }
        });
        child.stderr.on("data", (d) => {
          err += d.toString();
        });
        child.on("error", rej);
        child.on("close", (code) => res({ code, out, err }));
      });

    try {
      fixture.listen(0, "127.0.0.1");
      await once(fixture, "listening");
      const addr = fixture.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP port");
      const base = `http://127.0.0.1:${addr.port}`;
      const issuer = "00000000-0000-4000-8000-000000000000";

      const ver = await runBin(["--version"], {});
      expect(ver.code).toBe(0);
      expect(ver.out.trim()).toBe(`appstore-connect-mcp ${PKG_VERSION}`);

      const help = await runBin(["--help"], {});
      expect(help.code).toBe(0);
      expect(help.out).toContain("Usage:");

      const init = await runBin(["init"], { ASC_BASE_URL: base }, [
        `'${rawKey}'\n`,
        "\n",
        `${issuer}\n`,
        "88001122\n",
        "Y\n",
      ]);
      const savedKey = join(fakeHome, ".appstore", "AuthKey_TESTKEY123.p8");
      expect(init.code).toBe(0);
      expect(existsSync(savedKey)).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(savedKey).mode & 0o777).toBe(0o600);
      }
      expect(init.out).toContain(`ASC_PRIVATE_KEY_PATH="${savedKey}"`);
      expect(init.out).toContain("~/.gemini/config/mcp_config.json");

      const doc = await runBin(["doctor"], {
        ASC_BASE_URL: base,
        ASC_ISSUER_ID: issuer,
        ASC_KEY_ID: "TESTKEY123",
        ASC_PRIVATE_KEY_PATH: savedKey,
        ASC_DEFAULT_BUNDLE_ID: "com.example.recorder",
      });
      expect(doc.code).toBe(0);
      expect(doc.out).toContain("[PASS] Live API:");
      expect(doc.out).toContain("bundleId=com.example.recorder");

      const auditLogPath = join(tmp, "e2e-audit.jsonl");
      writeFileSync(
        auditLogPath,
        `${JSON.stringify({
          ts: "2026-12-26T15:00:00.000Z",
          tool: "asc_create_version",
          method: "POST",
          path: "/v1/appStoreVersions",
          reason: "Create v1.2.0",
          dryRun: true,
          outcome: "dry_run",
        })}\n`,
      );
      const auditCli = await runBin(["audit-log", "--limit", "10", "--json"], {
        ASC_AUDIT_LOG_PATH: auditLogPath,
      });
      expect(auditCli.code).toBe(0);
      expect(JSON.parse(auditCli.out)).toMatchObject({
        totalEntries: 1,
        shownEntries: 1,
      });
    } finally {
      fixture.closeAllConnections();
      if (fixture.listening) await new Promise<void>((r) => fixture.close(() => r()));
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
