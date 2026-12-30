/**
 * Clean-Room Production Tarball (`npm pack`) Verification Gate (Layer 6).
 *
 * Packs the exact publishable `.tgz`, asserts size/hygiene/manifest rules, extracts it into
 * an isolated clean-room temp directory outside the git workspace with ONLY the 3 production
 * runtime dependencies (`@modelcontextprotocol/sdk`, `jose`, `zod`), and verifies CLI + STDIO MCP execution.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PKG_VERSION = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")).version;
const cleanTmp = mkdtempSync(join(tmpdir(), "asc-cleanroom-pack-"));

const { Client } = await import(
  pathToFileURL(join(ROOT, "node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js")).href
);
const { StdioClientTransport } = await import(
  pathToFileURL(join(ROOT, "node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js")).href
);

console.log("Running Clean-Room Production Tarball (`npm pack`) Verification Gate...");

try {
  // 1. Pack production tarball into isolated temp directory
  const rawJson = execFileSync("npm", ["pack", "--json", "--pack-destination", cleanTmp], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const packMeta = JSON.parse(rawJson)[0];
  const tgzPath = join(cleanTmp, packMeta.filename);
  const tgzBytes = statSync(tgzPath).size;

  assert.ok(
    tgzBytes <= 200 * 1024,
    `Tarball size ${(tgzBytes / 1024).toFixed(1)} kB exceeds 200 kB ceiling`,
  );

  const filePaths = packMeta.files.map((f) => f.path);
  const requiredFiles = [
    "dist/index.js",
    "dist/openapi/schema-index.json",
    "server.json",
    "llms.txt",
    "skills/appstore-connect/SKILL.md",
    "schemas/asc-policy.schema.json",
    "LICENSE",
    "NOTICE",
    "TRADEMARK.md",
    "SECURITY.md",
    "README.md",
    "CHANGELOG.md",
  ];
  for (const req of requiredFiles) {
    assert.ok(filePaths.includes(req), `Packed tarball is missing required file: ${req}`);
  }
  for (const fp of filePaths) {
    assert.ok(!fp.endsWith(".js.map"), `Tarball leaked source map: ${fp}`);
    assert.ok(!fp.startsWith("tests/"), `Tarball leaked test file: ${fp}`);
    assert.ok(!fp.startsWith("src/"), `Tarball leaked raw TypeScript source: ${fp}`);
    assert.ok(!fp.startsWith("spec/"), `Tarball leaked raw 40MB OpenAPI spec: ${fp}`);
    assert.ok(!fp.endsWith(".p8") && !fp.includes(".env"), `Tarball leaked secret file: ${fp}`);
  }
  console.log(
    `  [PASS] Tarball Hygiene & Footprint: ${(tgzBytes / 1024).toFixed(1)} kB <= 200 kB (${filePaths.length} files, 0 source maps/tests/secrets)`,
  );

  // 2. Extract into isolated directory outside workspace with ONLY the 3 runtime dependencies
  const extractDir = join(cleanTmp, "isolated-install");
  mkdirSync(extractDir, { recursive: true });
  execFileSync("tar", ["-xzf", tgzPath, "-C", extractDir]);

  const pkgRoot = join(extractDir, "package");
  const isolatedNodeModules = join(pkgRoot, "node_modules");
  mkdirSync(join(isolatedNodeModules, "@modelcontextprotocol"), { recursive: true });

  symlinkSync(
    join(ROOT, "node_modules/@modelcontextprotocol/sdk"),
    join(isolatedNodeModules, "@modelcontextprotocol/sdk"),
    "dir",
  );
  symlinkSync(join(ROOT, "node_modules/jose"), join(isolatedNodeModules, "jose"), "dir");
  symlinkSync(join(ROOT, "node_modules/zod"), join(isolatedNodeModules, "zod"), "dir");

  const packedBin = join(pkgRoot, "dist/index.js");
  assert.ok(existsSync(packedBin), "Extracted dist/index.js missing");
  for (const fp of filePaths.filter((p) => p.startsWith("dist/") && p.endsWith(".js"))) {
    const jsHeader = readFileSync(join(pkgRoot, fp), "utf8").slice(0, 320);
    assert.ok(
      jsHeader.includes("Copyright 2026 Gaurav Pandey") &&
        jsHeader.includes("SPDX-License-Identifier: Apache-2.0"),
      `Compiled file ${fp} in tarball is missing Copyright/SPDX attribution header`,
    );
  }

  // 3. Execute CLI commands against the isolated extracted tarball
  const verOut = execFileSync(process.execPath, [packedBin, "--version"], {
    cwd: cleanTmp,
    encoding: "utf8",
  }).trim();
  assert.equal(verOut, `appstore-connect-mcp ${PKG_VERSION}`);

  const helpOut = execFileSync(process.execPath, [packedBin, "--help"], {
    cwd: cleanTmp,
    encoding: "utf8",
  });
  assert.ok(helpOut.includes("Usage:"));

  const auditOut = JSON.parse(
    execFileSync(process.execPath, [packedBin, "audit-log", "--json"], {
      cwd: cleanTmp,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: cleanTmp,
        ASC_AUDIT_LOG_PATH: join(cleanTmp, "none.jsonl"),
      },
      encoding: "utf8",
    }),
  );
  assert.equal(auditOut.totalEntries, 0);
  console.log("  [PASS] Clean-Room CLI Execution: --version, --help, and audit-log --json");

  // 4. Execute real STDIO MCP protocol handshake & offline tool call against isolated tarball
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [packedBin],
    cwd: cleanTmp,
    env: { PATH: process.env.PATH ?? "", HOME: cleanTmp, ASC_TOOLSETS: "all" },
    stderr: "pipe",
  });
  const client = new Client({ name: "cleanroom-verifier", version: "1.0.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 72);
    const specRes = await client.readResource({ uri: "asc://spec/info" });
    assert.equal(JSON.parse(specRes.contents[0].text).operationCount, 1342);
    const lintRes = await client.callTool({
      name: "asc_lint_metadata",
      arguments: { locales: [{ locale: "en-US", name: "Mac Free App" }] },
    });
    assert.equal(lintRes.structuredContent.passed, false);
  } finally {
    await client.close().catch(() => {});
  }
  console.log(
    "  [PASS] Clean-Room STDIO MCP Execution: 72 tools, OpenAPI index, and policy linter",
  );
} finally {
  rmSync(cleanTmp, { recursive: true, force: true });
}

console.log("\nClean-Room Production Tarball Gate PASSED!");
