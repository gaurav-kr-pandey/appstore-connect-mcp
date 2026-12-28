// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { AscTokenManager } from "../auth/jwt.js";
import { AscHttpClient, type JsonApiDocument, type JsonApiResource } from "../client/http.js";
import { loadConfig } from "../config.js";
import { getSpecSummary } from "../openapi/index.js";
import { loadPolicyConfig } from "../policy/config.js";

export async function runDoctorCli(): Promise<number> {
  const config = loadConfig();
  const spec = getSpecSummary();
  const loadedPolicy = loadPolicyConfig(config.policyConfigPath);

  console.log("\nApp Store Connect MCP — Doctor\n");
  console.log(
    `  OpenAPI Spec:  Apple ASC API v${spec.specVersion} (${spec.operationCount} operations)`,
  );
  console.log(`  Read-Only:     ${config.readOnly ? "ENABLED (ASC_READ_ONLY=1)" : "disabled"}`);
  console.log(`  Toolsets:      ${Array.from(config.toolsets).join(", ")}`);
  console.log(
    `  Policy Config: ${loadedPolicy.sourcePath ?? "built-in Apple policy defaults (5.2.5 / 5.2.1 / 2.3.7)"}`,
  );
  const defaultScope =
    config.defaultAppId || loadedPolicy.policy.defaultAppId
      ? `appId=${config.defaultAppId ?? loadedPolicy.policy.defaultAppId}`
      : config.defaultBundleId
        ? `bundleId=${config.defaultBundleId}`
        : "none (pass appId per call or set ASC_DEFAULT_APP_ID / ASC_DEFAULT_BUNDLE_ID)";
  console.log(`  Default Scope: ${defaultScope}`);

  let hasError = false;

  if (!config.credentials) {
    console.log(`  [FAIL] Credentials: ${config.credentialsError}`);
    hasError = true;
  } else {
    console.log(
      `  [PASS] Credentials: keyId=${config.credentials.keyId} (${config.credentials.privateKeySource})`,
    );
    if (config.credentials.keyPermissionsWarning) {
      console.log(`  [WARN] Key Perms:   ${config.credentials.keyPermissionsWarning}`);
    } else {
      console.log("  [PASS] Key Perms:   safe");
    }

    const tm = new AscTokenManager(config.credentials);
    try {
      await tm.verifyKeyCanSign();
      console.log("  [PASS] ES256 JWT:   signed successfully via jose WebCrypto");
    } catch (err) {
      console.log(`  [FAIL] ES256 JWT:   ${err instanceof Error ? err.message : String(err)}`);
      hasError = true;
    }

    if (!hasError) {
      const client = new AscHttpClient(tm, {
        baseUrl: config.baseUrl,
        readOnly: true,
        debug: config.debug,
      });
      try {
        const doc = await client.get<JsonApiDocument<JsonApiResource[]>>("/v1/apps", { limit: 1 });
        const count = Array.isArray(doc.data) ? doc.data.length : 0;
        console.log(
          `  [PASS] Live API:    authenticated against ${config.baseUrl} (${count} app sample returned)`,
        );
      } catch (err) {
        console.log(`  [FAIL] Live API:    ${err instanceof Error ? err.message : String(err)}`);
        hasError = true;
      }
    }
  }

  console.log(
    `  [${config.vendorNumber ? "PASS" : "INFO"}] Vendor Num:  ${config.vendorNumber ? "configured" : "not set (optional; needed only for Sales/Finance reports)"}`,
  );
  console.log("");
  return hasError ? 1 : 0;
}
