// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { AscTokenManager } from "../auth/jwt.js";
import { loadConfig, type ServerConfig } from "../config.js";
import { getSpecSummary } from "../openapi/index.js";
import { loadPolicyConfig } from "../policy/config.js";
import {
  DOCS_TROUBLESHOOTING_URL,
  detectMcpClients,
  detectVersionManagedNode,
  probeAppleAuthWithClock,
  readClientAppStoreConfig,
} from "./setup-helpers.js";

function resolveDoctorEnv(baseEnv: NodeJS.ProcessEnv): {
  env: NodeJS.ProcessEnv;
  sourceLabel: string;
  driftWarnings: string[];
} {
  const hasShellCreds = Boolean(
    baseEnv.ASC_ISSUER_ID?.trim() ||
      baseEnv.ASC_KEY_ID?.trim() ||
      baseEnv.ASC_PRIVATE_KEY_PATH?.trim() ||
      baseEnv.ASC_PRIVATE_KEY?.trim(),
  );
  if (hasShellCreds) {
    return { env: baseEnv, sourceLabel: "shell environment", driftWarnings: [] };
  }

  // Auto-discover configured appstore-connect entries from detected local MCP client configs (EC-21)
  const found: Array<{ name: string; path: string; env: Record<string, string> }> = [];
  const parseErrors: string[] = [];

  for (const client of detectMcpClients({ checkClaudeCli: false })) {
    if (client.kind !== "json" || !client.configPath) continue;
    const read = readClientAppStoreConfig(client.configPath);
    if (read.parseError) {
      parseErrors.push(`${client.name} (${client.configPath}): invalid JSON (${read.parseError})`);
      continue;
    }
    if (read.hasAppStoreConnect && read.existingEnv) {
      found.push({ name: client.name, path: client.configPath, env: read.existingEnv });
    }
  }

  const primary = found[0];
  if (!primary) {
    return { env: baseEnv, sourceLabel: "shell environment (not set)", driftWarnings: parseErrors };
  }

  const driftWarnings = [...parseErrors];
  if (found.length > 1) {
    const keyIds = new Set(found.map((f) => f.env.ASC_KEY_ID ?? "(unset)"));
    const readOnlyModes = new Set(found.map((f) => f.env.ASC_READ_ONLY ?? "0"));
    if (keyIds.size > 1 || readOnlyModes.size > 1) {
      driftWarnings.push(
        `Multiple AI client configs have different appstore-connect settings (${found.map((f) => `${f.name}: keyId=${f.env.ASC_KEY_ID ?? "unset"}, readOnly=${f.env.ASC_READ_ONLY ?? "0"}`).join(" | ")}).`,
      );
    }
  }

  return {
    env: { ...baseEnv, ...primary.env },
    sourceLabel: `${primary.name} (${primary.path})`,
    driftWarnings,
  };
}

export async function runDoctorCli(): Promise<number> {
  const resolved = resolveDoctorEnv(process.env);
  const spec = getSpecSummary();

  console.log("\nApp Store Connect MCP — Doctor\n");
  console.log(`  Config Source: ${resolved.sourceLabel}`);
  console.log(
    `  OpenAPI Spec:  Apple ASC API v${spec.specVersion} (${spec.operationCount} operations)`,
  );

  let hasError = false;
  let config: ServerConfig;

  try {
    config = loadConfig(resolved.env);
  } catch (err) {
    console.log(`  [FAIL] Config:      ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  Docs: ${DOCS_TROUBLESHOOTING_URL}\n`);
    return 1;
  }

  console.log(`  Read-Only:     ${config.readOnly ? "ENABLED (ASC_READ_ONLY=1)" : "disabled"}`);
  console.log(`  Toolsets:      ${Array.from(config.toolsets).join(", ")}`);
  if (config.toolsetsWarning) {
    console.log(`  [FAIL] Config:      ${config.toolsetsWarning}`);
    hasError = true;
  }

  try {
    const loadedPolicy = loadPolicyConfig(config.policyConfigPath);
    if (loadedPolicy.warning) {
      console.log(`  [WARN] Policy:      ${loadedPolicy.warning}`);
    } else {
      console.log(
        `  Policy Config: ${loadedPolicy.sourcePath ?? "built-in Apple policy defaults (5.2.5 / 5.2.1 / 2.3.7)"}`,
      );
    }
    const defaultScope =
      config.defaultAppId || loadedPolicy.policy.defaultAppId
        ? `appId=${config.defaultAppId ?? loadedPolicy.policy.defaultAppId}`
        : config.defaultBundleId
          ? `bundleId=${config.defaultBundleId}`
          : "none (pass appId per call or set ASC_DEFAULT_APP_ID / ASC_DEFAULT_BUNDLE_ID)";
    console.log(`  Default Scope: ${defaultScope}`);
  } catch (err) {
    console.log(`  [FAIL] Policy:      ${err instanceof Error ? err.message : String(err)}`);
    hasError = true;
  }

  for (const warn of resolved.driftWarnings) {
    console.log(`  [WARN] Client Sync: ${warn}`);
  }

  const managedNode = detectVersionManagedNode();
  if (managedNode.managed && managedNode.resolvedNpxPath) {
    console.log(
      `  [INFO] Node PATH:   Managed by ${managedNode.manager}. If GUI clients (Claude Desktop/Cursor) fail with 'spawn npx ENOENT', use "${managedNode.resolvedNpxPath}".`,
    );
  }

  if (!config.credentials) {
    console.log(`  [FAIL] Credentials: ${config.credentialsError}`);
    console.log(`  Docs: ${DOCS_TROUBLESHOOTING_URL}#troubleshooting`);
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
    let canSign = false;
    try {
      await tm.verifyKeyCanSign();
      console.log("  [PASS] ES256 JWT:   signed successfully via jose WebCrypto");
      canSign = true;
    } catch (err) {
      console.log(`  [FAIL] ES256 JWT:   ${err instanceof Error ? err.message : String(err)}`);
      console.log(`  Docs: ${DOCS_TROUBLESHOOTING_URL}#apple-team-keys-vs-individual-keys`);
      hasError = true;
    }

    if (canSign) {
      const probe = await probeAppleAuthWithClock(config.baseUrl, tm);
      if (probe.clockSkew) {
        if (probe.clockSkew.status === "ok") {
          console.log(
            `  [PASS] System Clock: synchronized (drift ${probe.clockSkew.skewSeconds}s)`,
          );
        } else {
          const tag = probe.clockSkew.status === "fail" ? "FAIL" : "WARN";
          console.log(`  [${tag}] System Clock: ${probe.clockSkew.message}`);
          if (probe.clockSkew.status === "fail") hasError = true;
        }
      }

      if (probe.ok) {
        console.log(
          `  [PASS] Live API:    authenticated against ${config.baseUrl} (${probe.apps.length} app sample returned)`,
        );
      } else {
        const diag = probe.error;
        console.log(`  [FAIL] Live API:    ${diag?.summary ?? "Apple API check failed"}`);
        for (const step of diag?.steps ?? []) {
          console.log(`         - ${step}`);
        }
        console.log(
          `         Docs: ${DOCS_TROUBLESHOOTING_URL}#${diag?.docAnchor ?? "troubleshooting"}`,
        );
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
