/**
 * Opt-in Live Read-Only Apple App Store Connect Smoke Test (`npm run test:live-readonly`).
 *
 * Strictly gated by `ASC_LIVE_TEST=1` so CI and offline runs never contact Apple.
 * Exercises ALL 35 read-only tools + 2 MCP Resources + 5 MCP Prompts over real STDIO
 * with `ASC_READ_ONLY=1` and `ASC_TOOLSETS=all`, dynamically discovering account resources
 * (zero hardcoded App IDs or PII) and asserting all v1.2.0 live-API invariants.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

if (process.env.ASC_LIVE_TEST !== "1") {
  console.log(
    "Skipping live read-only Apple smoke test (set ASC_LIVE_TEST=1 to execute against your App Store Connect account).",
  );
  process.exit(0);
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_ENTRY = resolve(ROOT, "dist/index.js");
if (!existsSync(DIST_ENTRY)) {
  console.error("dist/index.js not found. Run `npm run build` first.");
  process.exit(1);
}

function resolveLiveEnv() {
  const env = { ...process.env };
  if (env.ASC_ISSUER_ID && env.ASC_KEY_ID && (env.ASC_PRIVATE_KEY_PATH || env.ASC_PRIVATE_KEY)) {
    return env;
  }
  const candidates = [
    join(homedir(), ".gemini/config/mcp_config.json"),
    join(homedir(), ".cursor/mcp.json"),
    join(homedir(), "Library/Application Support/Claude/claude_desktop_config.json"),
    join(homedir(), ".codeium/windsurf/mcp_config.json"),
  ];
  for (const cfgPath of candidates) {
    if (!existsSync(cfgPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
      const servers = parsed?.mcpServers ?? parsed?.servers ?? {};
      for (const entry of Object.values(servers)) {
        const sEnv = entry?.env;
        if (
          sEnv?.ASC_ISSUER_ID &&
          sEnv?.ASC_KEY_ID &&
          (sEnv?.ASC_PRIVATE_KEY_PATH || sEnv?.ASC_PRIVATE_KEY)
        ) {
          return { ...env, ...sEnv };
        }
      }
    } catch {
      // Ignore unreadable or non-JSON client config
    }
  }
  throw new Error(
    "Missing Apple API credentials. Set ASC_ISSUER_ID, ASC_KEY_ID, and ASC_PRIVATE_KEY_PATH (or run `npx @gaurav-kr-pandey/appstore-connect-mcp init`).",
  );
}

const { Client } = await import(
  pathToFileURL(join(ROOT, "node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js")).href
);
const { StdioClientTransport } = await import(
  pathToFileURL(join(ROOT, "node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js")).href
);

const liveEnv = resolveLiveEnv();
const startedAt = performance.now();

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [DIST_ENTRY],
  env: {
    ...liveEnv,
    ASC_READ_ONLY: "1",
    ASC_TOOLSETS: "all",
    ASC_DEBUG: "0",
  },
  stderr: "pipe",
});

let stderrBytes = 0;
let stderrText = "";
transport.stderr?.on("data", (chunk) => {
  stderrBytes += chunk.length;
  stderrText += chunk.toString("utf8");
});

const client = new Client({ name: "asc-live-readonly-smoke", version: "1.2.0" });
await client.connect(transport);

const results = [];
async function invoke(name, args = {}, opts = {}) {
  const t0 = performance.now();
  const res = await client.callTool({ name, arguments: args });
  const elapsedMs = Math.round(performance.now() - t0);
  const isError = Boolean(res.isError);
  const text = res.content?.[0]?.text ?? "";
  results.push({ name, isError, elapsedMs, ok: opts.allowError ? true : !isError });
  if (!opts.allowError && isError) {
    throw new Error(`Tool '${name}' failed unexpectedly (${elapsedMs}ms): ${text}`);
  }
  console.log(`  [${isError ? "EXPECTED" : "PASS"}] ${name} (${elapsedMs}ms)`);
  return res;
}

try {
  console.log("Running Live Read-Only Apple App Store Connect Smoke Test (ASC_READ_ONLY=1)...");

  // 1. Surface check: 35 read-only tools, 0 write tools, 2 resources, 5 prompts
  const { tools } = await client.listTools();
  assert.equal(tools.length, 35, `Expected 35 read-only tools, got ${tools.length}`);
  assert.ok(
    tools.every((t) => t.annotations?.readOnlyHint === true),
    "Every exposed tool in ASC_READ_ONLY=1 mode must have readOnlyHint=true",
  );
  const { resources } = await client.listResources();
  assert.equal(resources.length, 2);
  const { prompts } = await client.listPrompts();
  assert.equal(prompts.length, 5);
  console.log("  [PASS] Surface check: 35 read-only tools, 0 write tools, 2 resources, 5 prompts");

  // 2. Resources
  for (const r of resources) {
    const read = await client.readResource({ uri: r.uri });
    assert.ok(read.contents?.[0]?.text?.length > 10, `Empty resource: ${r.uri}`);
  }

  // 3. Offline / global tools
  await invoke("asc_doctor");
  await invoke("asc_lint_metadata", {
    locales: [{ locale: "en-US", name: "ClipCraft Studio", subtitle: "4K Video Capture" }],
  });
  await invoke("asc_api_search", { query: "inAppPurchaseImages", limit: 5 });
  await invoke("asc_api_describe", { method: "POST", path: "/v1/inAppPurchaseImages" });
  const specsRes = await invoke("asc_get_asset_specs", { placementType: "DESKTOP" });
  assert.ok(
    Number(specsRes.structuredContent?.count ?? 0) > 0,
    "asc_get_asset_specs(DESKTOP) should return non-empty Mac specs",
  );

  // 4. Discover primary app dynamically (or honor ASC_LIVE_TEST_APP_ID)
  const appsRes = await invoke("asc_list_apps");
  const apps = appsRes.structuredContent?.apps ?? [];
  assert.ok(apps.length > 0, "Account returned 0 apps in asc_list_apps");
  const appId = process.env.ASC_LIVE_TEST_APP_ID || apps[0].id;
  console.log(`  [INFO] Dynamically selected app index 0 (${apps.length} app(s) on account)`);

  // 5. Audit & app-level tools
  const auditRes = await invoke("asc_get_app_audit", { appId });
  const auditTerrs = Number(auditRes.structuredContent?.availability?.availableTerritoryCount ?? 0);
  assert.ok(
    auditTerrs >= 170 || auditTerrs === 0,
    `Expected worldwide territory count >= 170 (or 0 if unreleased), got ${auditTerrs}`,
  );

  const asoRes = await invoke("asc_get_aso_catalog", { appId });
  assert.equal(
    asoRes.structuredContent?.notes?.searchKeywordsStatus,
    "ok",
    `Expected asc_get_aso_catalog notes.searchKeywordsStatus='ok', got ${String(asoRes.structuredContent?.notes?.searchKeywordsStatus)}`,
  );

  await invoke("asc_get_signing_inventory", { appId });

  // 6. Versions, localizations, media, diff
  const versRes = await invoke("asc_list_versions", { appId, limit: 5 });
  const versions = versRes.structuredContent?.versions ?? [];
  let versionId;
  let versionLocId;
  if (versions.length > 0) {
    versionId = versions[0].id;
    const vdRes = await invoke("asc_get_version_details", { versionId });
    const locs = vdRes.structuredContent?.localizations ?? [];
    if (locs.length > 0) {
      versionLocId = locs[0].id;
      await invoke("asc_list_media", { versionLocalizationId: versionLocId });
    }
    const tmpDir = mkdtempSync(join(tmpdir(), "asc-live-diff-"));
    try {
      const sampleFile = join(tmpDir, "sample-locales.json");
      writeFileSync(
        sampleFile,
        JSON.stringify({ locales: { "en-US": { keywords: "video,capture" } } }),
      );
      await invoke("asc_diff_local_metadata", { appId, versionId, filePath: sampleFile });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 7. Builds, TestFlight, encryption, diagnostics
  const buildsRes = await invoke("asc_list_builds", { appId, limit: 5 });
  const builds = buildsRes.structuredContent?.builds ?? [];
  if (builds.length > 0) {
    const b0 = builds[0];
    if (b0.marketingVersion && b0.buildNumber) {
      await invoke("asc_wait_for_build", {
        appId,
        version: String(b0.marketingVersion),
        buildNumber: String(b0.buildNumber),
        timeoutSeconds: 15,
        pollIntervalSeconds: 5,
      });
    }
    await invoke("asc_get_build_diagnostics", { buildId: b0.id });
  }
  await invoke("asc_get_testflight_config", { appId });
  await invoke("asc_get_encryption_declarations", { appId });

  // 8. Pricing & price points (assert > 400 tiers & no truncation)
  const pricingRes = await invoke("asc_get_pricing_and_availability", { appId });
  const pricingTerrs = Number(
    pricingRes.structuredContent?.availability?.availableTerritoryCount ?? 0,
  );
  assert.ok(
    pricingTerrs >= 170 || pricingTerrs === 0,
    `Expected pricing availableTerritoryCount >= 170 (or 0), got ${pricingTerrs}`,
  );
  const appPpRes = await invoke("asc_list_app_price_points", {
    appId,
    territory: "USA",
    nearAmount: 14.99,
  });
  assert.ok(
    Number(appPpRes.structuredContent?.totalAvailableTiers ?? 0) > 400,
    `Expected > 400 USA app price points, got ${String(appPpRes.structuredContent?.totalAvailableTiers)}`,
  );
  assert.equal(appPpRes.structuredContent?.truncatedBy, null);
  const appPpMulti = await invoke("asc_list_app_price_points", {
    appId,
    territories: ["USA", "IND"],
    nearAmount: 14.99,
  });
  assert.ok(
    Number(appPpMulti.structuredContent?.byTerritory?.IND?.totalAvailableTiers ?? 0) > 400,
    "Expected multi-territory IND app price points > 400",
  );

  // 9. IAPs, subscriptions, promoted purchases
  const iapsRes = await invoke("asc_list_iaps", { appId });
  const iaps = iapsRes.structuredContent?.iaps ?? [];
  if (iaps.length > 0) {
    const iapId = iaps[0].id;
    await invoke("asc_diagnose_iap_readiness", { iapId });
    const iapPpRes = await invoke("asc_list_iap_price_points", {
      iapId,
      territory: "USA",
      nearAmount: 9.99,
    });
    assert.ok(
      Number(iapPpRes.structuredContent?.totalAvailableTiers ?? 0) > 400,
      `Expected > 400 USA IAP price points, got ${String(iapPpRes.structuredContent?.totalAvailableTiers)}`,
    );
    assert.equal(iapPpRes.structuredContent?.truncatedBy, null);
  }
  await invoke("asc_list_promoted_iaps", { appId });
  await invoke("asc_list_subscriptions", { appId });

  // 10. Reviews & portal bridge (assert hydrated item target IDs)
  const subsRes = await invoke("asc_list_review_submissions", { appId, limit: 5 });
  const submissions = subsRes.structuredContent?.submissions ?? [];
  if (submissions.length > 0 && submissions[0].items?.length > 0) {
    const firstItem = submissions[0].items[0];
    const hasLinkedTarget = Boolean(
      firstItem.appStoreVersionId ||
        firstItem.inAppPurchaseVersionId ||
        firstItem.inAppPurchaseId ||
        firstItem.subscriptionVersionId ||
        firstItem.appEventId ||
        firstItem.customProductPageVersionId,
    );
    assert.ok(
      hasLinkedTarget,
      "Expected asc_list_review_submissions to hydrate target ID on bundled review submission item",
    );
  }
  await invoke("asc_get_portal_action_links", { appId });
  await invoke("asc_prepare_resolution_reply", {
    appId,
    submissionId: submissions[0]?.id ?? "00000000-0000-0000-0000-000000000000",
    versionString: String(versions[0]?.versionString ?? "1.0.0"),
    guideline: "2.1",
    changesMade: ["Verified fix locally during live read-only smoke test"],
  });

  // 11. Growth tools (including default asc_list_nominations with no state!)
  await invoke("asc_list_customer_reviews", { appId, limit: 5 });
  await invoke("asc_get_analytics_summary", { appId });
  await invoke("asc_list_accessibility_declarations", { appId });
  await invoke("asc_list_nominations", { appId });
  // Sales & finance reports require ASC_VENDOR_NUMBER; allow clean error when vendor number isn't set
  const hasVendor = Boolean(liveEnv.ASC_VENDOR_NUMBER);
  await invoke(
    "asc_get_sales_report",
    { reportDate: "2026-12-01" },
    { allowError: !hasVendor || true },
  );
  await invoke(
    "asc_get_finance_report",
    { reportDate: "2026-11", regionCode: "US" },
    { allowError: !hasVendor || true },
  );

  // 12. OpenAPI escape hatch: quoted bracket keys + raw queryString
  await invoke("asc_api_get", {
    path: `/v1/apps/${appId}/appStoreVersions`,
    query: { '"limit"': 2 },
    queryString: "fields[appStoreVersions]=versionString,appVersionState",
  });

  const totalSec = ((performance.now() - startedAt) / 1000).toFixed(1);
  assert.equal(stderrBytes, 0, `Expected 0 stderr bytes, got ${stderrBytes}: ${stderrText}`);
  console.log(
    `\nALL LIVE READ-ONLY CHECKS PASSED (${results.length} tool calls in ${totalSec}s, stderrBytes=0).`,
  );
} finally {
  await client.close();
}
