// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export const ALL_TOOLSETS = [
  "audit",
  "apps",
  "versions",
  "testflight",
  "media",
  "iap",
  "pricing",
  "reviews",
  "growth",
  "api",
] as const;

export type ToolsetName = (typeof ALL_TOOLSETS)[number];

export const DEFAULT_TOOLSETS: readonly ToolsetName[] = [
  "audit",
  "apps",
  "versions",
  "testflight",
  "reviews",
  "api",
];

export interface AscCredentials {
  issuerId: string;
  keyId: string;
  privateKeyPem: string;
  privateKeySource: "file" | "env";
  privateKeyPath?: string;
  keyPermissionsWarning?: string;
}

export interface ServerConfig {
  credentials: AscCredentials | null;
  credentialsError?: string;
  vendorNumber?: string;
  defaultAppId?: string;
  defaultBundleId?: string;
  toolsets: Set<ToolsetName>;
  toolsetsWarning?: string;
  readOnly: boolean;
  policyConfigPath?: string;
  maxResponseChars: number;
  maxRequestsPerMinute: number;
  auditLogPath: string;
  debug: boolean;
  baseUrl: string;
}

export function expandHome(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return resolve(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

export function normalizePrivateKeyPem(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("BEGIN PRIVATE KEY") || trimmed.includes("BEGIN EC PRIVATE KEY")) {
    return `${trimmed.replace(/\\n/g, "\n").trim()}\n`;
  }
  // Try Base64 decoding (common in CI / container secrets)
  const decoded = Buffer.from(trimmed, "base64").toString("utf8").trim();
  if (decoded.includes("BEGIN PRIVATE KEY") || decoded.includes("BEGIN EC PRIVATE KEY")) {
    return `${decoded.replace(/\\n/g, "\n").trim()}\n`;
  }
  throw new Error(
    "Invalid ASC_PRIVATE_KEY format: expected PKCS#8 PEM ('-----BEGIN PRIVATE KEY-----') or Base64-encoded PEM.",
  );
}

export function checkKeyFilePermissions(filePath: string): string | undefined {
  if (process.platform === "win32") return undefined;
  try {
    const mode = statSync(filePath).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      return `Private key file '${filePath}' has overly permissive mode 0${mode.toString(8)}. Run: chmod 600 "${filePath}"`;
    }
  } catch {
    // Stat failure handled when reading key
  }
  return undefined;
}

export function parseToolsets(raw?: string): Set<ToolsetName> {
  if (!raw || raw.trim() === "") {
    return new Set(DEFAULT_TOOLSETS);
  }
  const tokens = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.includes("all")) {
    return new Set(ALL_TOOLSETS);
  }
  const validSet = new Set<string>(ALL_TOOLSETS);
  const selected = new Set<ToolsetName>();
  const unknown: string[] = [];
  for (const token of tokens) {
    if (validSet.has(token)) {
      selected.add(token as ToolsetName);
    } else {
      unknown.push(token);
    }
  }
  if (unknown.length > 0) {
    throw new Error(
      `Unknown ASC_TOOLSETS entries: ${unknown.join(", ")}. Valid toolsets: ${ALL_TOOLSETS.join(", ")}, or 'all'.`,
    );
  }
  return selected.size > 0 ? selected : new Set(DEFAULT_TOOLSETS);
}

export function parseToolsetsLenient(raw?: string): {
  toolsets: Set<ToolsetName>;
  warning?: string;
} {
  try {
    return { toolsets: parseToolsets(raw) };
  } catch (err) {
    const tokens = (raw ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const validSet = new Set<string>(ALL_TOOLSETS);
    const selected = new Set<ToolsetName>();
    for (const token of tokens) {
      if (validSet.has(token)) {
        selected.add(token as ToolsetName);
      }
    }
    const fallback = selected.size > 0 ? selected : new Set(DEFAULT_TOOLSETS);
    const msg = err instanceof Error ? err.message : String(err);
    const warning = `${msg} Falling back to: ${Array.from(fallback).join(", ")}.`;
    console.warn(`[appstore-connect-mcp] Config warning: ${warning}`);
    return { toolsets: fallback, warning };
  }
}

function parseBoolEnv(value?: string): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

function parsePositiveInt(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!value || value.trim() === "") return fallback;
  const n = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    return fallback;
  }
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const issuerId = env.ASC_ISSUER_ID?.trim() || "";
  const keyId = env.ASC_KEY_ID?.trim() || "";
  const keyPathRaw = env.ASC_PRIVATE_KEY_PATH?.trim() || "";
  const keyContentRaw = env.ASC_PRIVATE_KEY?.trim() || "";

  let credentials: AscCredentials | null = null;
  let credentialsError: string | undefined;

  if (!issuerId || !keyId || (!keyPathRaw && !keyContentRaw)) {
    const missing: string[] = [];
    if (!issuerId) missing.push("ASC_ISSUER_ID");
    if (!keyId) missing.push("ASC_KEY_ID");
    if (!keyPathRaw && !keyContentRaw) missing.push("ASC_PRIVATE_KEY_PATH or ASC_PRIVATE_KEY");
    credentialsError = `Missing App Store Connect credentials: ${missing.join(", ")}. Run 'npx @gaurav-kr-pandey/appstore-connect-mcp init' or set environment variables.`;
  } else {
    try {
      if (keyContentRaw) {
        credentials = {
          issuerId,
          keyId,
          privateKeyPem: normalizePrivateKeyPem(keyContentRaw),
          privateKeySource: "env",
        };
      } else {
        const expanded = expandHome(keyPathRaw);
        if (!existsSync(expanded)) {
          credentialsError = `Private key file not found at ASC_PRIVATE_KEY_PATH: ${expanded}`;
        } else {
          const rawPem = readFileSync(expanded, "utf8");
          const keyPermissionsWarning = checkKeyFilePermissions(expanded);
          if (keyPermissionsWarning) {
            console.warn(`[appstore-connect-mcp] Security warning: ${keyPermissionsWarning}`);
          }
          credentials = {
            issuerId,
            keyId,
            privateKeyPem: normalizePrivateKeyPem(rawPem),
            privateKeySource: "file",
            privateKeyPath: expanded,
            keyPermissionsWarning,
          };
        }
      }
    } catch (err) {
      credentialsError = err instanceof Error ? err.message : String(err);
    }
  }

  const baseUrlRaw = env.ASC_BASE_URL?.trim() || "https://api.appstoreconnect.apple.com";
  const baseUrl = baseUrlRaw.replace(/\/+$/, "").replace(/\/v\d+$/, "");

  const auditLogPath = env.ASC_AUDIT_LOG_PATH?.trim()
    ? expandHome(env.ASC_AUDIT_LOG_PATH)
    : expandHome("~/.appstore/asc-mcp-audit.jsonl");

  const parsedToolsets = parseToolsetsLenient(env.ASC_TOOLSETS);

  return {
    credentials,
    credentialsError,
    vendorNumber: env.ASC_VENDOR_NUMBER?.trim() || undefined,
    defaultAppId: env.ASC_DEFAULT_APP_ID?.trim() || undefined,
    defaultBundleId: env.ASC_DEFAULT_BUNDLE_ID?.trim() || undefined,
    toolsets: parsedToolsets.toolsets,
    toolsetsWarning: parsedToolsets.warning,
    readOnly: parseBoolEnv(env.ASC_READ_ONLY),
    policyConfigPath: env.ASC_POLICY_CONFIG_PATH?.trim()
      ? expandHome(env.ASC_POLICY_CONFIG_PATH)
      : undefined,
    maxResponseChars: parsePositiveInt(env.ASC_MAX_RESPONSE_CHARS, 80_000, 4_000, 500_000),
    maxRequestsPerMinute: parsePositiveInt(env.ASC_MAX_REQUESTS_PER_MINUTE, 120, 10, 600),
    auditLogPath,
    debug: parseBoolEnv(env.ASC_DEBUG),
    baseUrl,
  };
}
