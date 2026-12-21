import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_ENTRY = resolve(ROOT, "dist/index.js");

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

    // 1. Tools: ASC_READ_ONLY=1 + ASC_TOOLSETS=all -> 32 read-only tools, ZERO write tools
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(32);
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

    // 3. Prompts: all 5 workflow slash commands
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(
      expect.arrayContaining([
        "pre-release-audit",
        "aso-localization-review",
        "launch-cutover-plan",
        "customer-review-triage",
        "rejection-triage",
      ]),
    );
    const promptResult = await client.getPrompt({
      name: "pre-release-audit",
      arguments: { appId: "1234567890", platform: "MAC_OS" },
    });
    expect(promptResult.messages[0]?.role).toBe("user");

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

  it("exposes 37 default tools and all 69 tools when ASC_TOOLSETS=all without ASC_READ_ONLY", async () => {
    const defaultClient = await connectStdioServer({});
    const { tools: defaultTools } = await defaultClient.listTools();
    expect(defaultTools).toHaveLength(37);

    const allClient = await connectStdioServer({ ASC_TOOLSETS: "all" });
    const { tools: allTools } = await allClient.listTools();
    expect(allTools).toHaveLength(69);

    const mutate = allTools.find((t) => t.name === "asc_api_mutate");
    expect(mutate?.annotations?.readOnlyHint).toBe(false);
    expect(mutate?.annotations?.destructiveHint).toBe(true);

    const cutover = allTools.find((t) => t.name === "asc_execute_launch_cutover");
    expect(cutover?.annotations?.readOnlyHint).toBe(false);
    expect(cutover?.annotations?.destructiveHint).toBe(true);
  });
});
