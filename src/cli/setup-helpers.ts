// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AscTokenManager } from "../auth/jwt.js";
import { AscApiError, translateAscHttpError } from "../client/errors.js";
import { expandHome, normalizePrivateKeyPem } from "../config.js";

export const APPLE_API_KEYS_URL = "https://appstoreconnect.apple.com/access/integrations/api";
export const DOCS_TROUBLESHOOTING_URL =
  "https://github.com/gaurav-kr-pandey/appstore-connect-mcp/blob/main/docs/SETUP_AND_TROUBLESHOOTING.md";

export const ISSUER_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const KEY_ID_REGEX = /^[A-Z0-9]{10}$/i;
export const AUTH_KEY_FILENAME_REGEX = /^AuthKey_([A-Z0-9]{10})\.p8$/i;

const WRONG_APPLE_EXTENSIONS = new Set([
  ".p12",
  ".cer",
  ".crt",
  ".der",
  ".mobileprovision",
  ".pub",
]);

export interface DiscoveredKey {
  path: string;
  filename: string;
  locationLabel: string;
  keyId: string;
  mtimeMs: number;
}

export interface KeyDiscoveryResult {
  keys: DiscoveredKey[];
  permissionBlockedDirs: Array<{ label: string; dir: string; code: string }>;
}

export interface KeyPathInspectionResult {
  ok: boolean;
  resolvedPath?: string;
  autoKeyId?: string;
  pem?: string;
  isDirectoryWithKeys?: DiscoveredKey[];
  errorTitle?: string;
  errorDetail?: string;
  remediation?: string;
  docAnchor?: string;
}

export interface DetectedMcpClient {
  id: "antigravity" | "cursor" | "claude-desktop" | "windsurf" | "claude-code";
  name: string;
  configPath?: string;
  kind: "json" | "cli";
  detected: boolean;
  configExists: boolean;
  skillDir?: string;
}

export interface ClientConfigReadResult {
  exists: boolean;
  parseError?: string;
  readError?: string;
  hasAppStoreConnect: boolean;
  existingEnv?: Record<string, string>;
  otherServerCount: number;
  rawObject?: Record<string, unknown>;
}

export interface ClientConfigWriteResult {
  ok: boolean;
  backupPath?: string;
  error?: string;
  docAnchor?: string;
}

export interface ClockSkewResult {
  skewSeconds: number;
  status: "ok" | "warn" | "fail";
  message?: string;
}

export interface DiagnosedError {
  summary: string;
  steps: string[];
  docAnchor: string;
  isRoleForbidden?: boolean;
}

export interface LiveAuthProbeResult {
  ok: boolean;
  status: number;
  apps: Array<{ id: string; name: string; bundleId: string }>;
  clockSkew?: ClockSkewResult;
  error?: DiagnosedError;
}

/**
 * Strips Finder drag-and-drop quotes and shell-escaped spaces from pasted CLI paths.
 */
export function cleanCliPathInput(raw: string): string {
  let cleaned = raw.trim();
  if (
    (cleaned.startsWith("'") && cleaned.endsWith("'")) ||
    (cleaned.startsWith('"') && cleaned.endsWith('"'))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned.replace(/\\ /g, " ");
}

export function formatRelativeAge(mtimeMs: number, nowMs: number = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - mtimeMs) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string };
  return e.name === "AbortError" || e.code === "ABORT_ERR" || e.code === "ERR_USE_AFTER_CLOSE";
}

/**
 * Detects version-managed Node (nvm/fnm/volta/asdf/mise/nodenv) where macOS GUI clients
 * such as Claude Desktop may fail with `spawn npx ENOENT` unless given an absolute npx path.
 */
export function detectVersionManagedNode(execPath: string = process.execPath): {
  managed: boolean;
  manager?: string;
  resolvedNpxPath?: string;
} {
  const patterns: Array<[string, RegExp]> = [
    ["nvm", /[/\\]\.nvm[/\\]/i],
    ["fnm", /[/\\](?:\.fnm|fnm_multishells)[/\\]/i],
    ["volta", /[/\\]\.volta[/\\]/i],
    ["asdf", /[/\\]\.asdf[/\\]/i],
    ["mise", /[/\\]\.local[/\\]share[/\\]mise[/\\]/i],
    ["nodenv", /[/\\]\.nodenv[/\\]/i],
  ];
  for (const [manager, regex] of patterns) {
    if (regex.test(execPath)) {
      const npxName = process.platform === "win32" ? "npx.cmd" : "npx";
      const candidate = join(dirname(execPath), npxName);
      return {
        managed: true,
        manager,
        resolvedNpxPath: existsSync(candidate) ? candidate : candidate,
      };
    }
  }
  return { managed: false };
}

export function discoverP8Keys(
  dirs: Array<{ label: string; dir: string }> = [
    { label: "Downloads", dir: expandHome("~/Downloads") },
    { label: "~/.appstore", dir: expandHome("~/.appstore") },
  ],
): KeyDiscoveryResult {
  const keys: DiscoveredKey[] = [];
  const permissionBlockedDirs: Array<{ label: string; dir: string; code: string }> = [];

  for (const { label, dir } of dirs) {
    if (!existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? "EACCES";
      if (code === "EPERM" || code === "EACCES") {
        permissionBlockedDirs.push({ label, dir, code });
      }
      continue;
    }
    for (const entry of entries) {
      const match = entry.match(AUTH_KEY_FILENAME_REGEX);
      if (!match?.[1]) continue;
      const full = join(dir, entry);
      try {
        const st = statSync(full);
        if (st.isFile()) {
          keys.push({
            path: full,
            filename: entry,
            locationLabel: label,
            keyId: match[1].toUpperCase(),
            mtimeMs: st.mtimeMs,
          });
        }
      } catch {
        // Ignore unreadable entry
      }
    }
  }

  keys.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { keys, permissionBlockedDirs };
}

/**
 * Validates a user-provided .p8 path and produces specific, actionable error messages
 * for directories, iCloud stubs, wrong Apple file types, RSA/SSH keys, empty/HTML files,
 * and unreadable permissions.
 */
export function inspectKeyPath(rawInput: string): KeyPathInspectionResult {
  const cleaned = cleanCliPathInput(rawInput);
  if (!cleaned) {
    return {
      ok: false,
      errorTitle: "No file path entered",
      errorDetail: "Please enter or drag-and-drop your downloaded AuthKey_XXXXXXXXXX.p8 file.",
    };
  }

  const resolvedPath = expandHome(cleaned);

  if (!existsSync(resolvedPath)) {
    // Check for macOS iCloud Drive evicted stub (.AuthKey_XXXX.p8.icloud)
    const icloudStub = join(dirname(resolvedPath), `.${basename(resolvedPath)}.icloud`);
    if (existsSync(icloudStub)) {
      return {
        ok: false,
        resolvedPath,
        errorTitle: "File is offloaded to iCloud Drive",
        errorDetail: `Found an iCloud placeholder at ${icloudStub}, not the downloaded key.`,
        remediation:
          "Open that folder in Finder, click the cloud download icon next to the .p8 file, then retry.",
        docAnchor: "macos-downloads-permission-or-icloud-stubs",
      };
    }
    return {
      ok: false,
      resolvedPath,
      errorTitle: "File not found",
      errorDetail: `No file exists at: ${resolvedPath}`,
      remediation:
        "Check the path for typos, drag and drop AuthKey_XXXXXXXXXX.p8 directly from Finder into this window, or type 'open' to create/download a key in App Store Connect.",
      docAnchor: "macos-downloads-permission-or-icloud-stubs",
    };
  }

  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(resolvedPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? "EACCES";
    return {
      ok: false,
      resolvedPath,
      errorTitle: `Cannot inspect path (${code})`,
      errorDetail: err instanceof Error ? err.message : String(err),
      remediation: `Check folder/file permissions on "${resolvedPath}".`,
    };
  }

  if (st.isDirectory()) {
    const inside = discoverP8Keys([{ label: basename(resolvedPath), dir: resolvedPath }]);
    if (inside.keys.length > 0) {
      return {
        ok: false,
        resolvedPath,
        isDirectoryWithKeys: inside.keys,
        errorTitle: "Folder provided instead of a .p8 file",
        errorDetail: `Found ${inside.keys.length} AuthKey_*.p8 file(s) inside ${resolvedPath}.`,
      };
    }
    return {
      ok: false,
      resolvedPath,
      errorTitle: "Folder provided instead of a .p8 file",
      errorDetail: `"${resolvedPath}" is a directory and contains no AuthKey_*.p8 files.`,
      remediation: "Select the AuthKey_XXXXXXXXXX.p8 file itself rather than the enclosing folder.",
    };
  }

  const ext = extname(resolvedPath).toLowerCase();
  if (WRONG_APPLE_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      resolvedPath,
      errorTitle: `Wrong Apple file type (${ext})`,
      errorDetail: `"${basename(resolvedPath)}" looks like a signing certificate, provisioning profile, or public key — not an App Store Connect API .p8 key.`,
      remediation:
        "Download a Team API Key (.p8) from App Store Connect -> Users and Access -> Integrations -> App Store Connect API -> Team Keys.",
      docAnchor: "apple-team-keys-vs-individual-keys",
    };
  }

  let rawContent: string;
  try {
    rawContent = readFileSync(resolvedPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? "EACCES";
    return {
      ok: false,
      resolvedPath,
      errorTitle: `Cannot read private key (${code})`,
      errorDetail: `Permission denied reading "${resolvedPath}".`,
      remediation: `Fix file permissions with: chmod 600 "${resolvedPath}"`,
    };
  }

  const trimmed = rawContent.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      resolvedPath,
      errorTitle: "Private key file is empty (0 bytes)",
      errorDetail: `"${resolvedPath}" has no contents (the download may have been interrupted).`,
      remediation:
        "Re-check your download or generate a new Team API Key in App Store Connect (Apple allows only one download per key).",
      docAnchor: "apple-team-keys-vs-individual-keys",
    };
  }

  if (/^<!doctype\s+html|^<html/i.test(trimmed)) {
    return {
      ok: false,
      resolvedPath,
      errorTitle: "File contains an HTML page instead of a .p8 key",
      errorDetail: `"${basename(resolvedPath)}" starts with HTML markup (Apple session may have expired during download).`,
      remediation:
        "Sign back in to App Store Connect and download a fresh AuthKey_*.p8 Team API Key.",
      docAnchor: "apple-team-keys-vs-individual-keys",
    };
  }

  if (
    trimmed.includes("BEGIN RSA PRIVATE KEY") ||
    trimmed.includes("BEGIN OPENSSH PRIVATE KEY") ||
    trimmed.includes("BEGIN CERTIFICATE")
  ) {
    return {
      ok: false,
      resolvedPath,
      errorTitle: "Wrong key type (RSA / SSH / Certificate)",
      errorDetail:
        "App Store Connect API requires an Apple PKCS#8 ES256 private key ('-----BEGIN PRIVATE KEY-----'), not an SSH/RSA key or certificate.",
      remediation:
        "Download a Team API Key (.p8) from App Store Connect -> Users and Access -> Integrations -> App Store Connect API -> Team Keys.",
      docAnchor: "apple-team-keys-vs-individual-keys",
    };
  }

  let pem: string;
  try {
    pem = normalizePrivateKeyPem(trimmed);
  } catch (err) {
    return {
      ok: false,
      resolvedPath,
      errorTitle: "Invalid .p8 private key format",
      errorDetail: err instanceof Error ? err.message : String(err),
      remediation:
        "Verify you selected the unmodified AuthKey_XXXXXXXXXX.p8 file downloaded from App Store Connect.",
      docAnchor: "apple-team-keys-vs-individual-keys",
    };
  }

  const autoKeyId = basename(resolvedPath).match(AUTH_KEY_FILENAME_REGEX)?.[1]?.toUpperCase();
  return {
    ok: true,
    resolvedPath,
    autoKeyId,
    pem,
  };
}

export function canOpenBrowser(
  env: NodeJS.ProcessEnv = process.env,
  isTty: boolean = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  platform: NodeJS.Platform = process.platform,
): { canOpen: boolean; reason?: string } {
  if (!isTty) {
    return { canOpen: false, reason: "non-interactive terminal" };
  }
  if (env.CI === "true" || env.CI === "1") {
    return { canOpen: false, reason: "CI environment" };
  }
  if (env.SSH_CONNECTION || env.SSH_TTY) {
    return { canOpen: false, reason: "SSH session" };
  }
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return { canOpen: false, reason: "headless Linux (DISPLAY unset)" };
  }
  return { canOpen: true };
}

export function openBrowserUrl(
  url: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ opened: boolean; error?: string }> {
  return new Promise((res) => {
    let cmd: string;
    let args: string[];
    if (platform === "darwin") {
      cmd = "open";
      args = [url];
    } else if (platform === "win32") {
      cmd = "cmd";
      args = ["/c", "start", "", url];
    } else {
      cmd = "xdg-open";
      args = [url];
    }

    let settled = false;
    const finish = (result: { opened: boolean; error?: string }) => {
      if (!settled) {
        settled = true;
        res(result);
      }
    };

    try {
      const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
      child.once("error", (err) => {
        finish({ opened: false, error: err.message });
      });
      // Give spawn a short window to emit ENOENT synchronously/asynchronously, then unref
      const timer = setTimeout(() => {
        child.unref();
        finish({ opened: true });
      }, 250);
      child.once("exit", (code) => {
        clearTimeout(timer);
        if (code === 0 || code === null) {
          finish({ opened: true });
        } else {
          finish({ opened: false, error: `${cmd} exited with code ${code}` });
        }
      });
    } catch (err) {
      finish({ opened: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/**
 * Watches a directory (default ~/Downloads) for a newly completed AuthKey_*.p8 download,
 * ignoring incomplete browser temp files (.crdownload, .part, .download).
 */
export function startDownloadsWatcher(options: {
  downloadsDir?: string;
  existingFiles?: Set<string>;
  startedAtMs?: number;
  intervalMs?: number;
  onDetected: (key: DiscoveredKey) => void;
  onPermissionDenied?: (code: string) => void;
}): { stop: () => void } {
  const dir = options.downloadsDir ?? expandHome("~/Downloads");
  const existing = options.existingFiles ?? new Set<string>();
  const startedAtMs = options.startedAtMs ?? Date.now();
  const intervalMs = options.intervalMs ?? 1000;
  let stopped = false;

  const tick = () => {
    if (stopped || !existsSync(dir)) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? "EACCES";
      if (code === "EPERM" || code === "EACCES") {
        stopped = true;
        clearInterval(timer);
        options.onPermissionDenied?.(code);
      }
      return;
    }

    for (const entry of entries) {
      const match = entry.match(AUTH_KEY_FILENAME_REGEX);
      if (!match?.[1]) continue;
      const full = join(dir, entry);
      try {
        const st = statSync(full);
        if (!st.isFile() || st.size < 100) continue;
        if (existing.has(full) && st.mtimeMs <= startedAtMs) continue;
        // Confirm download has finished writing valid PEM header
        const content = readFileSync(full, "utf8");
        if (!content.includes("BEGIN PRIVATE KEY") && !content.includes("BEGIN EC PRIVATE KEY")) {
          continue;
        }
        stopped = true;
        clearInterval(timer);
        options.onDetected({
          path: full,
          filename: entry,
          locationLabel: "Downloads",
          keyId: match[1].toUpperCase(),
          mtimeMs: st.mtimeMs,
        });
        return;
      } catch {
        // File may still be flushing; retry on next tick
      }
    }
  };

  const timer = setInterval(tick, intervalMs);
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

export function checkClockSkewFromDateHeader(
  dateHeader: string | null,
  nowMs: number = Date.now(),
): ClockSkewResult | undefined {
  if (!dateHeader) return undefined;
  const serverMs = Date.parse(dateHeader);
  if (!Number.isFinite(serverMs)) return undefined;
  const skewSeconds = Math.round(Math.abs(nowMs - serverMs) / 1000);
  if (skewSeconds > 300) {
    return {
      skewSeconds,
      status: "fail",
      message: `System clock differs from Apple servers by ${skewSeconds}s (> 5 min). Apple rejects ES256 JWTs when clocks are out of sync. Enable automatic Date & Time sync.`,
    };
  }
  if (skewSeconds > 120) {
    return {
      skewSeconds,
      status: "warn",
      message: `System clock differs from Apple servers by ${skewSeconds}s. Sync your OS clock to avoid intermittent 401 errors.`,
    };
  }
  return { skewSeconds, status: "ok" };
}

export function diagnoseAuthOrNetworkError(
  err: unknown,
  clockSkew?: ClockSkewResult,
): DiagnosedError {
  if (err instanceof AscApiError) {
    if (err.status === 401) {
      const steps = [
        "Confirm you downloaded a Team API Key from App Store Connect -> Users and Access -> Integrations -> App Store Connect API -> Team Keys (NOT an Individual Key and NOT an Apple Developer Portal APNs/Push .p8 key).",
        "Confirm ASC_ISSUER_ID is the 36-character UUID at the top of the Team Keys page (not your 10-character Team ID).",
        "Confirm ASC_KEY_ID matches the exact AuthKey_<KEY_ID>.p8 file and the key has not been revoked.",
      ];
      if (clockSkew && clockSkew.status !== "ok" && clockSkew.message) {
        steps.unshift(clockSkew.message);
      } else {
        steps.push(
          "Verify your system clock is synchronized automatically (Date & Time settings).",
        );
      }
      return {
        summary: "Apple rejected authentication (HTTP 401 Unauthorized).",
        steps,
        docAnchor: "401-unauthorized-or-wrong-key-type",
      };
    }

    if (err.status === 403) {
      return {
        summary: "Authenticated with Apple, but this key lacks permission (HTTP 403 Forbidden).",
        steps: [
          "Check your API key's role under App Store Connect -> Users and Access -> Integrations -> App Store Connect API.",
          "Admin or App Manager is recommended for full audits; Finance-only or Customer Support keys cannot list apps.",
          "Check App Store Connect -> Business to confirm all Apple Developer Program License Agreements are accepted.",
        ],
        docAnchor: "apple-key-roles-and-403-permissions",
        isRoleForbidden: true,
      };
    }

    return {
      summary: err.message,
      steps: err.options.remediation ? [err.options.remediation] : [],
      docAnchor: "troubleshooting",
    };
  }

  const rawMsg = err instanceof Error ? err.message : String(err);
  const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
  const code = cause?.code ?? (err as NodeJS.ErrnoException)?.code ?? "";

  if (
    /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_/i.test(
      `${code} ${cause?.message ?? ""} ${rawMsg}`,
    )
  ) {
    return {
      summary: `TLS certificate verification failed (${code || "corporate SSL proxy detected"}).`,
      steps: [
        "If you are on a corporate VPN or TLS-inspecting proxy (Zscaler, Netskope, etc.), export your corporate root CA certificate bundle.",
        "Set NODE_EXTRA_CA_CERTS=/path/to/corporate-ca.pem in your shell and MCP client env block.",
      ],
      docAnchor: "corporate-proxy-firewall-and-clock-skew",
    };
  }

  if (
    /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|fetch failed|AbortError/i.test(
      `${code} ${cause?.message ?? ""} ${rawMsg}`,
    )
  ) {
    return {
      summary: `Could not reach Apple App Store Connect API (${code || rawMsg}).`,
      steps: [
        "Check your internet connection, VPN, or corporate firewall rules for https://api.appstoreconnect.apple.com:443.",
        "Note: Offline tools (asc_lint_metadata, asc_api_search) still work without network access.",
      ],
      docAnchor: "corporate-proxy-firewall-and-clock-skew",
    };
  }

  if (/PKCS|ES256|importPKCS8|KeyObject|Invalid key/i.test(rawMsg)) {
    return {
      summary: `Private key could not be used for ES256 JWT signing (${rawMsg}).`,
      steps: [
        "Ensure the file is an unmodified EC P-256 PKCS#8 .p8 key downloaded from App Store Connect Team Keys.",
        "Do not use RSA, SSH, .p12, or .cer files.",
      ],
      docAnchor: "apple-team-keys-vs-individual-keys",
    };
  }

  return {
    summary: rawMsg,
    steps: [`See troubleshooting guide: ${DOCS_TROUBLESHOOTING_URL}`],
    docAnchor: "troubleshooting",
  };
}

/**
 * Probes live Apple API authentication directly so we also inspect Apple's HTTP `Date`
 * response header for system clock skew diagnostics.
 */
export async function probeAppleAuthWithClock(
  baseUrl: string,
  tokenManager: AscTokenManager,
  fetchImpl: typeof fetch = fetch,
): Promise<LiveAuthProbeResult> {
  let token: string;
  try {
    token = await tokenManager.getToken(true);
  } catch (err) {
    return {
      ok: false,
      status: 0,
      apps: [],
      error: diagnoseAuthOrNetworkError(err),
    };
  }

  const cleanBase = baseUrl.replace(/\/+$/, "").replace(/\/v\d+$/, "");
  const url = `${cleanBase}/v1/apps?limit=5`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);

  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
    });
    const clockSkew = checkClockSkewFromDateHeader(res.headers.get("date"));
    const bodyText = await res.text();

    if (!res.ok) {
      const ascErr = translateAscHttpError(res.status, "GET", "/v1/apps", bodyText);
      return {
        ok: false,
        status: res.status,
        apps: [],
        clockSkew,
        error: diagnoseAuthOrNetworkError(ascErr, clockSkew),
      };
    }

    const parsed = JSON.parse(bodyText) as {
      data?: Array<{ id?: string; attributes?: { name?: string; bundleId?: string } }>;
    };
    const apps = (Array.isArray(parsed.data) ? parsed.data : []).map((a) => ({
      id: a.id ?? "",
      name: a.attributes?.name ?? "(Unnamed App)",
      bundleId: a.attributes?.bundleId ?? "",
    }));

    return { ok: true, status: res.status, apps, clockSkew };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      apps: [],
      error: diagnoseAuthOrNetworkError(err),
    };
  } finally {
    clearTimeout(timeout);
  }
}

export function getClaudeDesktopConfigPath(
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  appData: string | undefined = process.env.APPDATA,
): string {
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  }
  if (platform === "win32") {
    return join(
      appData || join(home, "AppData", "Roaming"),
      "Claude",
      "claude_desktop_config.json",
    );
  }
  return join(home, ".config", "Claude", "claude_desktop_config.json");
}

function isCommandOnPath(cmd: string): boolean {
  const probe = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(probe, [cmd], { stdio: "ignore" });
  return res.status === 0;
}

export function detectMcpClients(options?: {
  home?: string;
  platform?: NodeJS.Platform;
  appData?: string;
  checkClaudeCli?: boolean;
}): DetectedMcpClient[] {
  const home = options?.home ?? homedir();
  const platform = options?.platform ?? process.platform;
  const appData = options?.appData ?? process.env.APPDATA;

  const agyDir = join(home, ".gemini", "config");
  const agyPath = join(agyDir, "mcp_config.json");

  const cursorDir = join(home, ".cursor");
  const cursorPath = join(cursorDir, "mcp.json");

  const claudeDesktopPath = getClaudeDesktopConfigPath(home, platform, appData);
  const claudeDesktopDir = dirname(claudeDesktopPath);

  const windsurfDir = join(home, ".codeium", "windsurf");
  const windsurfPath = join(windsurfDir, "mcp_config.json");

  const clients: DetectedMcpClient[] = [
    {
      id: "antigravity",
      name: "Antigravity",
      configPath: agyPath,
      kind: "json",
      detected: existsSync(agyDir) || existsSync(join(home, ".gemini", "antigravity-cli")),
      configExists: existsSync(agyPath),
      skillDir: join(home, ".gemini", "config", "skills", "appstore-connect"),
    },
    {
      id: "cursor",
      name: "Cursor",
      configPath: cursorPath,
      kind: "json",
      detected: existsSync(cursorDir),
      configExists: existsSync(cursorPath),
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      configPath: claudeDesktopPath,
      kind: "json",
      detected: existsSync(claudeDesktopDir),
      configExists: existsSync(claudeDesktopPath),
    },
    {
      id: "windsurf",
      name: "Windsurf",
      configPath: windsurfPath,
      kind: "json",
      detected: existsSync(windsurfDir),
      configExists: existsSync(windsurfPath),
    },
    {
      id: "claude-code",
      name: "Claude Code CLI",
      kind: "cli",
      detected:
        existsSync(join(home, ".claude")) ||
        existsSync(join(home, ".claude.json")) ||
        (options?.checkClaudeCli !== false && isCommandOnPath("claude")),
      configExists: existsSync(join(home, ".claude.json")),
      skillDir: join(home, ".claude", "skills", "appstore-connect"),
    },
  ];

  return clients;
}

export function readClientAppStoreConfig(filePath: string): ClientConfigReadResult {
  if (!existsSync(filePath)) {
    return { exists: false, hasAppStoreConnect: false, otherServerCount: 0 };
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    return {
      exists: true,
      readError: err instanceof Error ? err.message : String(err),
      hasAppStoreConnect: false,
      otherServerCount: 0,
    };
  }

  let parsed: unknown;
  try {
    parsed = raw.trim() === "" ? {} : JSON.parse(raw);
  } catch (err) {
    return {
      exists: true,
      parseError: err instanceof Error ? err.message : String(err),
      hasAppStoreConnect: false,
      otherServerCount: 0,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      exists: true,
      parseError: "Top-level JSON value is not an object.",
      hasAppStoreConnect: false,
      otherServerCount: 0,
    };
  }

  const obj = parsed as Record<string, unknown>;
  const servers =
    obj.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)
      ? (obj.mcpServers as Record<string, unknown>)
      : {};
  const keys = Object.keys(servers);
  const existing = servers["appstore-connect"];
  const hasAppStoreConnect = Boolean(existing && typeof existing === "object");

  let existingEnv: Record<string, string> | undefined;
  if (hasAppStoreConnect) {
    const envRaw = (existing as Record<string, unknown>).env;
    if (envRaw && typeof envRaw === "object" && !Array.isArray(envRaw)) {
      existingEnv = {};
      for (const [k, v] of Object.entries(envRaw as Record<string, unknown>)) {
        if (typeof v === "string") existingEnv[k] = v;
      }
    }
  }

  return {
    exists: true,
    hasAppStoreConnect,
    existingEnv,
    otherServerCount: keys.filter((k) => k !== "appstore-connect").length,
    rawObject: obj,
  };
}

/**
 * Safely merges ONLY `mcpServers["appstore-connect"]` into an AI client's JSON config:
 * - Never overwrites malformed JSON
 * - Creates a `.bak` backup if the file existed
 * - Preserves all other top-level keys and existing `mcpServers`
 * - Applies `chmod 600` on POSIX
 */
export function writeClientConfigSafely(
  filePath: string,
  serverEntry: { command: string; args: string[]; env: Record<string, string> },
): ClientConfigWriteResult {
  const current = readClientAppStoreConfig(filePath);
  if (current.readError) {
    return {
      ok: false,
      error: `Cannot read existing config at ${filePath}: ${current.readError}`,
      docAnchor: "client-config-write-errors",
    };
  }
  if (current.parseError) {
    return {
      ok: false,
      error: `Refused to overwrite ${filePath} because it contains invalid JSON (${current.parseError}). Your file was left untouched — fix the JSON syntax or paste the snippet manually.`,
      docAnchor: "client-config-write-errors",
    };
  }

  let backupPath: string | undefined;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    if (current.exists) {
      backupPath = `${filePath}.bak`;
      copyFileSync(filePath, backupPath);
      if (process.platform !== "win32") {
        try {
          chmodSync(backupPath, 0o600);
        } catch {
          // Ignore chmod error on backup
        }
      }
    }

    const nextObj: Record<string, unknown> = { ...(current.rawObject ?? {}) };
    const existingServers =
      nextObj.mcpServers &&
      typeof nextObj.mcpServers === "object" &&
      !Array.isArray(nextObj.mcpServers)
        ? { ...(nextObj.mcpServers as Record<string, unknown>) }
        : {};
    existingServers["appstore-connect"] = serverEntry;
    nextObj.mcpServers = existingServers;

    writeFileSync(filePath, `${JSON.stringify(nextObj, null, 2)}\n`, "utf8");
    if (process.platform !== "win32") {
      try {
        chmodSync(filePath, 0o600);
      } catch {
        // Ignore chmod failure on unsupported filesystems
      }
    }
    return { ok: true, backupPath };
  } catch (err) {
    return {
      ok: false,
      error: `Could not write ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      docAnchor: "client-config-write-errors",
    };
  }
}

export function getBundledSkillPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "../../skills/appstore-connect/SKILL.md");
}

export function installBundledSkill(targetDir: string): {
  ok: boolean;
  installedPath?: string;
  error?: string;
} {
  const sourcePath = getBundledSkillPath();
  if (!existsSync(sourcePath)) {
    return { ok: false, error: `Bundled SKILL.md not found at ${sourcePath}` };
  }
  const destPath = join(targetDir, "SKILL.md");
  try {
    mkdirSync(targetDir, { recursive: true });
    copyFileSync(sourcePath, destPath);
    return { ok: true, installedPath: destPath };
  } catch (err) {
    return {
      ok: false,
      error: `Could not install SKILL.md to ${destPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function suggestCliCommand(arg: string): string | undefined {
  const normalized = arg.trim().toLowerCase().replace(/^-+/, "");
  const map: Record<string, string> = {
    setup: "init",
    configure: "init",
    config: "init",
    install: "init",
    wizard: "init",
    docter: "doctor",
    check: "doctor",
    health: "doctor",
    diagnose: "doctor",
    verify: "doctor",
    audit: "audit-log",
    logs: "audit-log",
    log: "audit-log",
    help: "--help",
    version: "--version",
  };
  if (map[normalized]) return map[normalized];
  if (normalized.startsWith("ini")) return "init";
  if (normalized.startsWith("doc")) return "doctor";
  if (normalized.startsWith("aud")) return "audit-log";
  return undefined;
}
