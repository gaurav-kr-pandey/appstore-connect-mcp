// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

export const PolicyConfigSchema = z
  .object({
    $schema: z.string().optional(),
    defaultAppId: z.string().min(1).optional(),
    defaultPlatform: z.enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"]).optional(),
    minOsVersionFloor: z
      .string()
      .regex(/^\d+(\.\d+){0,2}$/, "Expected numeric OS version like '15.0' or '17.4'")
      .optional(),
    canonicalBrandName: z.string().min(1).optional(),
    forbiddenBrandTypos: z.array(z.string().min(1)).default([]),
    competitorKeywords: z.array(z.string().min(1)).default([]),
    allowedAppleTrademarks: z.array(z.string().min(1)).default([]),
    enforceGuideline525Trademarks: z.boolean().default(true),
    enforceGuideline237NoPriceInMetadata: z.boolean().default(true),
    requireManualReleaseBeforePriceCutover: z.boolean().default(false),
    placeholderBetaDescriptions: z
      .array(z.string().min(1))
      .default(["bugs and fixes", "bug fixes", "test", "testing", "tbd", "todo"]),
  })
  .strict();

export type PolicyConfig = z.infer<typeof PolicyConfigSchema>;

export const DEFAULT_POLICY_CONFIG: PolicyConfig = PolicyConfigSchema.parse({});

export function loadPolicyConfig(
  explicitPath?: string,
  options?: { allowFallbackOnError?: boolean },
): {
  policy: PolicyConfig;
  sourcePath?: string;
  warning?: string;
} {
  const candidate = explicitPath ?? resolve(process.cwd(), ".asc-policy.json");
  if (!existsSync(candidate)) {
    if (explicitPath) {
      return {
        policy: DEFAULT_POLICY_CONFIG,
        warning: `Configured ASC_POLICY_CONFIG_PATH not found at '${explicitPath}'; using built-in Apple policy defaults.`,
      };
    }
    return { policy: DEFAULT_POLICY_CONFIG };
  }

  try {
    const raw = JSON.parse(readFileSync(candidate, "utf8")) as unknown;
    const parsed = PolicyConfigSchema.parse(raw);
    return { policy: parsed, sourcePath: candidate };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const formatted = `Invalid policy config at '${candidate}': ${msg}`;
    if (options?.allowFallbackOnError) {
      const warning = `${formatted} (falling back to built-in Apple policy defaults).`;
      console.warn(`[appstore-connect-mcp] Policy warning: ${warning}`);
      return { policy: DEFAULT_POLICY_CONFIG, sourcePath: candidate, warning };
    }
    throw new Error(formatted);
  }
}
