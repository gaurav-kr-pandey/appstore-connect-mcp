/**
 * End-to-end protocol conformance smoke test using the Official MCP Inspector CLI
 * (`@modelcontextprotocol/inspector --cli`) against the compiled `dist/index.js` server.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_ENTRY = resolve(ROOT, "dist/index.js");
const hermeticHome = mkdtempSync(join(tmpdir(), "asc-inspector-hermetic-"));
process.on("exit", () => {
  try {
    rmSync(hermeticHome, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
});

if (!existsSync(DIST_ENTRY)) {
  console.error("dist/index.js not found. Run `npm run build` before `npm run test:inspector`.");
  process.exit(1);
}

function runInspector(cliArgs, envOverrides = {}) {
  const envPairs = ["-e", `HOME=${hermeticHome}`];
  for (const [k, v] of Object.entries(envOverrides)) {
    envPairs.push("-e", `${k}=${v}`);
  }
  const stdout = execFileSync(
    "npx",
    [
      "-y",
      "@modelcontextprotocol/inspector@latest",
      "--cli",
      ...envPairs,
      process.execPath,
      DIST_ENTRY,
      ...cliArgs,
    ],
    {
      cwd: hermeticHome,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    },
  );
  return JSON.parse(stdout);
}

console.log("Running Official MCP Inspector CLI conformance checks against dist/index.js...");

// 1. Default toolsets -> 39 tools (<= 40 context budget)
const defaultTools = runInspector(["--method", "tools/list"]);
assert.equal(
  defaultTools.tools.length,
  39,
  `Expected 39 default tools, got ${defaultTools.tools.length}`,
);
for (const tool of defaultTools.tools) {
  assert.ok(tool.annotations?.title, `Tool ${tool.name} missing annotations.title`);
  assert.equal(typeof tool.annotations?.readOnlyHint, "boolean");
}
console.log("  [PASS] tools/list (default toolsets): 39 tools with MCP annotations");

// 2. Read-only mode across all toolsets -> 35 read-only tools, 0 write tools
const readOnlyTools = runInspector(["--method", "tools/list"], {
  ASC_TOOLSETS: "all",
  ASC_READ_ONLY: "1",
});
assert.equal(
  readOnlyTools.tools.length,
  35,
  `Expected 35 read-only tools, got ${readOnlyTools.tools.length}`,
);
assert.ok(
  readOnlyTools.tools.every((t) => t.annotations?.readOnlyHint === true),
  "Expected every tool in ASC_READ_ONLY=1 mode to have readOnlyHint=true",
);
console.log("  [PASS] tools/list (ASC_TOOLSETS=all + ASC_READ_ONLY=1): 35 read-only tools");

// 3. Full catalog -> 72 tools (35 read-only + 37 write)
const allTools = runInspector(["--method", "tools/list"], {
  ASC_TOOLSETS: "all",
});
assert.equal(allTools.tools.length, 72, `Expected 72 total tools, got ${allTools.tools.length}`);
console.log("  [PASS] tools/list (ASC_TOOLSETS=all): 72 total tools");

// 4. MCP Resources -> list + read asc://spec/info & asc://policy/guidelines
const resources = runInspector(["--method", "resources/list"]);
assert.deepEqual(resources.resources.map((r) => r.uri).sort(), [
  "asc://policy/guidelines",
  "asc://spec/info",
]);
const specInfo = runInspector(["--method", "resources/read", "--uri", "asc://spec/info"]);
const specPayload = JSON.parse(specInfo.contents[0].text);
assert.equal(specPayload.specVersion, "4.6.1");
assert.equal(specPayload.operationCount, 1342);
console.log("  [PASS] resources/list & resources/read: Apple OpenAPI v4.6.1 (1,342 ops)");

// 5. MCP Prompts -> list + get pre-release-audit
const prompts = runInspector(["--method", "prompts/list"]);
assert.equal(prompts.prompts.length, 5);
const auditPrompt = runInspector([
  "--method",
  "prompts/get",
  "--prompt-name",
  "pre-release-audit",
  "--prompt-args",
  "appId=1234567890",
]);
assert.equal(auditPrompt.messages[0].role, "user");
console.log("  [PASS] prompts/list & prompts/get: 5 workflow prompts verified");

// 6. Offline tool invocation -> asc_lint_metadata catches Guideline 5.2.5 & 2.3.7 violations
const lintCall = runInspector([
  "--method",
  "tools/call",
  "--tool-name",
  "asc_lint_metadata",
  "--tool-arg",
  'locales=[{"locale":"en-US","name":"ClipCraft for Mac","subtitle":"Free $9.99 Recorder"}]',
]);
assert.equal(lintCall.structuredContent.passed, false);
assert.ok(lintCall.structuredContent.errorCount >= 2);
console.log(
  "  [PASS] tools/call (asc_lint_metadata): caught Guideline 5.2.5 & 2.3.7 violations cleanly",
);

console.log("\nOfficial MCP Inspector CLI suite passed (6/6 checks)!");
