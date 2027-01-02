// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AscTokenManager } from "./auth/jwt.js";
import { AscApiError } from "./client/errors.js";
import { AscHttpClient } from "./client/http.js";
import { loadConfig, type ServerConfig } from "./config.js";
import { createApiEscapeHatchTools } from "./domains/api.js";
import { createAppsReadTools } from "./domains/apps.js";
import { createAppsWriteTools } from "./domains/apps-write.js";
import { createAuditTools } from "./domains/audit.js";
import { createGrowthReadTools } from "./domains/growth.js";
import { createGrowthWriteTools } from "./domains/growth-write.js";
import { createIapReadTools } from "./domains/iap.js";
import { createIapWriteTools } from "./domains/iap-write.js";
import { createMediaReadTools } from "./domains/media.js";
import { createMediaWriteTools } from "./domains/media-write.js";
import { createPricingReadTools } from "./domains/pricing.js";
import { createPricingWriteTools } from "./domains/pricing-write.js";
import { createReviewsReadTools } from "./domains/reviews.js";
import { createReviewsWriteTools } from "./domains/reviews-write.js";
import { createTestFlightReadTools } from "./domains/testflight.js";
import { createTestFlightWriteTools } from "./domains/testflight-write.js";
import { createVersionsReadTools } from "./domains/versions.js";
import { createVersionsWriteTools } from "./domains/versions-write.js";
import { loadPolicyConfig, type PolicyConfig } from "./policy/config.js";
import { registerResourcesAndPrompts } from "./primitives/index.js";
import { WriteAuditLogger } from "./security/write-gate.js";
import { ToolRegistry } from "./tools/registry.js";
import type { RegisteredToolSpec, ToolContext } from "./tools/types.js";

function loadPackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const raw = readFileSync(resolve(here, "../package.json"), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback if package.json cannot be read
  }
  return "0.0.0";
}

export const SERVER_NAME = "appstore-connect-mcp";
export const SERVER_VERSION = loadPackageVersion();

export interface CreateServerOptions {
  config?: ServerConfig;
  policy?: PolicyConfig;
  client?: AscHttpClient;
}

export function collectAllToolSpecs(): RegisteredToolSpec[] {
  return [
    ...createAuditTools(),
    ...createAppsReadTools(),
    ...createAppsWriteTools(),
    ...createVersionsReadTools(),
    ...createVersionsWriteTools(),
    ...createTestFlightReadTools(),
    ...createTestFlightWriteTools(),
    ...createMediaReadTools(),
    ...createMediaWriteTools(),
    ...createIapReadTools(),
    ...createIapWriteTools(),
    ...createPricingReadTools(),
    ...createPricingWriteTools(),
    ...createReviewsReadTools(),
    ...createReviewsWriteTools(),
    ...createGrowthReadTools(),
    ...createGrowthWriteTools(),
    ...createApiEscapeHatchTools(),
  ];
}

export function createAppStoreConnectServer(options: CreateServerOptions = {}): {
  server: McpServer;
  registry: ToolRegistry;
  context: ToolContext;
} {
  const config = options.config ?? loadConfig();
  const loadedPolicy = options.policy
    ? { policy: options.policy }
    : loadPolicyConfig(config.policyConfigPath, { allowFallbackOnError: true });

  let lazyClient: AscHttpClient | null = options.client ?? null;

  const getClient = (): AscHttpClient => {
    if (lazyClient) return lazyClient;
    if (!config.credentials) {
      throw new AscApiError(
        401,
        "CREDENTIALS_NOT_CONFIGURED",
        config.credentialsError ?? "App Store Connect API credentials are not configured.",
        {
          remediation:
            "Set ASC_ISSUER_ID, ASC_KEY_ID, and ASC_PRIVATE_KEY_PATH (or ASC_PRIVATE_KEY), or run: npx @gaurav-kr-pandey/appstore-connect-mcp init",
        },
      );
    }
    const tokenManager = new AscTokenManager(config.credentials);
    lazyClient = new AscHttpClient(tokenManager, {
      baseUrl: config.baseUrl,
      readOnly: config.readOnly,
      debug: config.debug,
      maxRequestsPerMinute: config.maxRequestsPerMinute,
    });
    return lazyClient;
  };

  const context: ToolContext = {
    config,
    policy: loadedPolicy.policy,
    policySourcePath: loadedPolicy.sourcePath,
    policyWarning: loadedPolicy.warning,
    auditLogger: new WriteAuditLogger(config.auditLogPath),
    getClient,
  };

  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  const registry = new ToolRegistry();
  registry.registerAll(server, collectAllToolSpecs(), context);
  registerResourcesAndPrompts(server, context);

  return { server, registry, context };
}
