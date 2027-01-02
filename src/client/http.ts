// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { AscTokenManager } from "../auth/jwt.js";
import { redactHeaders, redactSecrets, redactString } from "../security/redactor.js";
import {
  AscApiError,
  RateLimitError,
  ReadOnlyBlockedError,
  RedirectBlockedError,
  translateAscHttpError,
} from "./errors.js";

export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

export interface JsonApiResource {
  type: string;
  id: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: unknown; links?: Record<string, string> }>;
  links?: Record<string, string>;
}

export interface JsonApiDocument<T = JsonApiResource | JsonApiResource[]> {
  data?: T;
  included?: JsonApiResource[];
  links?: { self?: string; next?: string; first?: string };
  meta?: Record<string, unknown>;
}

export interface AscRateLimitSnapshot {
  hourlyLimit?: number;
  hourlyRemaining?: number;
}

export interface AscHttpClientOptions {
  baseUrl: string;
  readOnly: boolean;
  debug?: boolean;
  maxRequestsPerMinute?: number;
  defaultTimeoutMs?: number;
  maxGetRetries?: number;
  maxChunkPutRetries?: number;
  lowQuotaThreshold?: number;
  criticalQuotaThreshold?: number;
  maxReportUncompressedBytes?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface PaginateResult {
  items: JsonApiResource[];
  included: JsonApiResource[];
  pagesFetched: number;
  truncatedBy?: "maxItems" | "maxChars" | "maxPages";
  nextCursor?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_GET_RETRIES = 3;
const MAX_CHUNK_PUT_RETRIES = 3;
const INITIAL_RETRY_DELAY_MS = 800;
const RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_MAX_REQUESTS_PER_MINUTE = 120;
const DEFAULT_LOW_QUOTA_THRESHOLD = 100;
const DEFAULT_CRITICAL_QUOTA_THRESHOLD = 25;
const LOW_QUOTA_PACING_MS = 400;
const CRITICAL_QUOTA_PACING_MS = 1_500;
const DEFAULT_MAX_REPORT_UNCOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MiB decompression ceiling
const MAX_SIGNED_DOWNLOAD_REDIRECTS = 3;

const gunzipAsync = promisify(gunzip);

async function decompressGzipBounded(
  bytes: Buffer,
  maxOutputBytes: number,
  pathLabel: string,
): Promise<Buffer> {
  try {
    return await gunzipAsync(bytes, { maxOutputLength: maxOutputBytes });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw new AscApiError(
        413,
        "REPORT_TOO_LARGE",
        `Decompressed report from '${pathLabel}' exceeded safety ceiling (${Math.round(maxOutputBytes / (1024 * 1024))} MiB). Narrow date/granularity filters.`,
      );
    }
    throw err;
  }
}

/**
 * Parses Apple's `X-Rate-Limit` response header (e.g. `user-hour-lim:3500;user-hour-rem:85;`).
 */
export function parseAscRateLimitHeader(
  headerValue: string | null | undefined,
): AscRateLimitSnapshot {
  if (!headerValue?.trim()) return {};
  const snapshot: AscRateLimitSnapshot = {};
  for (const part of headerValue.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const val = Number.parseInt(trimmed.slice(colonIdx + 1).trim(), 10);
    if (!Number.isFinite(val) || val < 0) continue;
    if (key === "user-hour-lim") snapshot.hourlyLimit = val;
    else if (key === "user-hour-rem") snapshot.hourlyRemaining = val;
  }
  return snapshot;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildQueryString(
  query?: Record<string, string | number | boolean | readonly (string | number)[] | undefined>,
): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [rawKey, val] of Object.entries(query)) {
    if (val === undefined) continue;
    // Strip accidental outer quotes injected by strict MCP client JSON marshalers around bracketed keys (e.g. '"filter[state]"')
    const key = rawKey.trim().replace(/^["'](.*)["']$/, "$1");
    if (!key) continue;
    if (Array.isArray(val)) {
      params.set(key, val.map(String).join(","));
    } else {
      params.set(key, String(val));
    }
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

function isGzipBuffer(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

/**
 * Security-hardened Apple App Store Connect HTTP client.
 *
 * Guarantees:
 * - Dual-layer read-only enforcement (throws 403 before JWT signing on non-GET)
 * - No automatic HTTP redirects (prevents Authorization Bearer leaks)
 * - Sliding-window client-side rate limiter (default 50 req/min)
 * - Retries transient 429/5xx/network errors on GET ONLY (never retries writes)
 * - Recursive redaction of secrets (demoAccountPassword, webhook secrets, JWTs)
 */
export class AscHttpClient {
  private readonly baseUrl: string;
  readonly readOnly: boolean;
  private readonly debug: boolean;
  private readonly maxRequestsPerMinute: number;
  private readonly defaultTimeoutMs: number;
  private readonly maxGetRetries: number;
  private readonly maxChunkPutRetries: number;
  private readonly lowQuotaThreshold: number;
  private readonly criticalQuotaThreshold: number;
  private readonly maxReportUncompressedBytes: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly requestTimestamps: number[] = [];
  private rateLimitChain: Promise<void> = Promise.resolve();
  private latestRateLimit: AscRateLimitSnapshot = {};

  constructor(
    private readonly tokenManager: AscTokenManager,
    options: AscHttpClientOptions,
  ) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "").replace(/\/v\d+$/, "");
    this.readOnly = options.readOnly;
    this.debug = options.debug ?? false;
    this.maxRequestsPerMinute = options.maxRequestsPerMinute ?? DEFAULT_MAX_REQUESTS_PER_MINUTE;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxGetRetries = options.maxGetRetries ?? MAX_GET_RETRIES;
    this.maxChunkPutRetries = Math.max(1, options.maxChunkPutRetries ?? MAX_CHUNK_PUT_RETRIES);
    this.lowQuotaThreshold = options.lowQuotaThreshold ?? DEFAULT_LOW_QUOTA_THRESHOLD;
    this.criticalQuotaThreshold =
      options.criticalQuotaThreshold ?? DEFAULT_CRITICAL_QUOTA_THRESHOLD;
    this.maxReportUncompressedBytes =
      options.maxReportUncompressedBytes ?? DEFAULT_MAX_REPORT_UNCOMPRESSED_BYTES;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleepImpl = options.sleepImpl ?? defaultSleep;
  }

  getRateLimitSnapshot(): AscRateLimitSnapshot {
    return { ...this.latestRateLimit };
  }

  private recordUpstreamRateLimit(headerValue: string | null): void {
    const parsed = parseAscRateLimitHeader(headerValue);
    if (parsed.hourlyLimit !== undefined || parsed.hourlyRemaining !== undefined) {
      this.latestRateLimit = {
        hourlyLimit: parsed.hourlyLimit ?? this.latestRateLimit.hourlyLimit,
        hourlyRemaining: parsed.hourlyRemaining ?? this.latestRateLimit.hourlyRemaining,
      };
    }
  }

  private async enforceRateLimit(): Promise<void> {
    const next = this.rateLimitChain.then(async () => {
      const rem = this.latestRateLimit.hourlyRemaining;
      if (rem !== undefined) {
        if (rem <= this.criticalQuotaThreshold) {
          await this.sleepImpl(CRITICAL_QUOTA_PACING_MS);
        } else if (rem <= this.lowQuotaThreshold) {
          await this.sleepImpl(LOW_QUOTA_PACING_MS);
        }
      }

      const now = Date.now();
      while (
        this.requestTimestamps.length > 0 &&
        now - (this.requestTimestamps[0] ?? 0) >= RATE_LIMIT_WINDOW_MS
      ) {
        this.requestTimestamps.shift();
      }
      if (this.requestTimestamps.length >= this.maxRequestsPerMinute) {
        const oldest = this.requestTimestamps[0] ?? now;
        const waitMs = Math.max(50, RATE_LIMIT_WINDOW_MS - (now - oldest) + 50);
        await this.sleepImpl(waitMs);
        const afterWait = Date.now();
        while (
          this.requestTimestamps.length > 0 &&
          afterWait - (this.requestTimestamps[0] ?? 0) >= RATE_LIMIT_WINDOW_MS
        ) {
          this.requestTimestamps.shift();
        }
      }
      this.requestTimestamps.push(Date.now());
    });
    this.rateLimitChain = next.catch(() => {});
    await next;
  }

  private resolveApiUrl(
    path: string,
    query?: Record<string, string | number | boolean | readonly (string | number)[] | undefined>,
  ): string {
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    const versionedPath = /^\/v\d+\//.test(cleanPath) ? cleanPath : `/v1${cleanPath}`;
    return `${this.baseUrl}${versionedPath}${buildQueryString(query)}`;
  }

  async requestJson<T = JsonApiDocument>(args: {
    method: HttpMethod;
    path: string;
    query?: Record<string, string | number | boolean | readonly (string | number)[] | undefined>;
    body?: unknown;
    timeoutMs?: number;
  }): Promise<{ status: number; data: T }> {
    // Defense-in-depth read-only block BEFORE JWT signing or network I/O
    if (this.readOnly && args.method !== "GET") {
      throw new ReadOnlyBlockedError(args.method, args.path);
    }

    const url = this.resolveApiUrl(args.path, args.query);
    const maxAttempts = args.method === "GET" ? this.maxGetRetries : 1;
    let lastError: unknown;
    let retried401WithFreshJwt = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await this.enforceRateLimit();
      const token = await this.tokenManager.getToken(attempt > 1 || retried401WithFreshJwt);

      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      };
      let serializedBody: string | undefined;
      if (args.body !== undefined) {
        headers["Content-Type"] = "application/json";
        serializedBody = JSON.stringify(args.body);
      }

      if (this.debug) {
        console.error(
          `[asc-http] ${args.method} ${redactString(url)} attempt=${attempt}/${maxAttempts} headers=${JSON.stringify(redactHeaders(headers))}`,
        );
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), args.timeoutMs ?? this.defaultTimeoutMs);

      try {
        const res = await this.fetchImpl(url, {
          method: args.method,
          headers,
          body: serializedBody,
          redirect: "manual",
          signal: controller.signal,
        });
        this.recordUpstreamRateLimit(res.headers.get("x-rate-limit"));

        if (res.status >= 300 && res.status < 400) {
          throw new RedirectBlockedError(res.status, args.method, args.path);
        }

        if (res.status === 429) {
          const retryAfter = Number.parseInt(res.headers.get("retry-after") ?? "2", 10);
          const safeWait =
            Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 60) : 2;
          const err = new RateLimitError(safeWait, args.method, args.path);
          if (args.method === "GET" && attempt < maxAttempts) {
            await this.sleepImpl(safeWait * 1000);
            lastError = err;
            continue;
          }
          throw err;
        }

        if (res.status === 204) {
          return { status: 204, data: {} as T };
        }

        const rawText = await res.text();
        if (!res.ok) {
          // Single forced JWT refresh retry on HTTP 401 (recovers cached token rejected after sleep/wake clock drift)
          if (res.status === 401 && !retried401WithFreshJwt) {
            retried401WithFreshJwt = true;
            attempt -= 1;
            continue;
          }
          const apiErr = translateAscHttpError(res.status, args.method, args.path, rawText);
          // Retry 5xx ONLY on GET; NEVER retry POST/PATCH/DELETE
          if (args.method === "GET" && res.status >= 500 && attempt < maxAttempts) {
            await this.sleepImpl(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1));
            lastError = apiErr;
            continue;
          }
          throw apiErr;
        }

        const parsed = rawText ? (JSON.parse(rawText) as T) : ({} as T);
        return { status: res.status, data: redactSecrets(parsed) };
      } catch (err) {
        lastError = err;
        if (err instanceof AscApiError) {
          throw err;
        }
        // Network/abort error: retry ONLY on GET
        if (args.method === "GET" && attempt < maxAttempts) {
          await this.sleepImpl(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1));
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new AscApiError(
          0,
          "NETWORK_ERROR",
          `Network error on ${args.method} ${args.path}: ${msg}`,
          {
            method: args.method,
            path: args.path,
            remediation:
              args.method === "GET"
                ? "Check internet connectivity and retry."
                : "Write was NOT automatically retried to prevent duplicate mutations. Verify current App Store Connect state before retrying.",
          },
        );
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  async get<T = JsonApiDocument>(
    path: string,
    query?: Record<string, string | number | boolean | readonly (string | number)[] | undefined>,
  ): Promise<T> {
    const res = await this.requestJson<T>({ method: "GET", path, query });
    return res.data;
  }

  async post<T = JsonApiDocument>(path: string, body: unknown): Promise<T> {
    const res = await this.requestJson<T>({ method: "POST", path, body });
    return res.data;
  }

  async patch<T = JsonApiDocument>(path: string, body: unknown): Promise<T> {
    const res = await this.requestJson<T>({ method: "PATCH", path, body });
    return res.data;
  }

  async delete(path: string, body?: unknown): Promise<void> {
    await this.requestJson({ method: "DELETE", path, body });
  }

  /**
   * Uploads a fixed byte-range chunk to an Apple presigned storage URL (never attaches ASC Bearer JWT,
   * rejects non-HTTPS and redirects, enforces ASC_READ_ONLY, and retries transient 429/5xx/network errors
   * on the idempotent pre-commit byte slice up to maxChunkPutRetries while failing immediately on 3xx/4xx).
   */
  async putPresignedChunk(
    signedUrl: string,
    headers: Record<string, string>,
    chunk: Buffer,
    timeoutMs = 120_000,
  ): Promise<void> {
    if (this.readOnly) {
      throw new ReadOnlyBlockedError("PUT", signedUrl);
    }
    const parsed = new URL(signedUrl);
    if (parsed.protocol !== "https:") {
      throw new AscApiError(400, "INVALID_UPLOAD_URL", "Refused non-HTTPS presigned upload URL.");
    }

    // Strip any accidental Authorization header from caller-provided map
    const safeHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      if (!/^authorization$/i.test(k)) {
        safeHeaders[k] = v;
      }
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxChunkPutRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const bodyView = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        const res = await this.fetchImpl(signedUrl, {
          method: "PUT",
          headers: safeHeaders,
          body: bodyView,
          redirect: "manual",
          signal: controller.signal,
        });

        if (res.status >= 300 && res.status < 400) {
          throw new RedirectBlockedError(res.status, "PUT", parsed.pathname);
        }
        if (res.ok) {
          return;
        }

        const text = await res.text().catch(() => "");
        const chunkErr = new AscApiError(
          res.status,
          "UPLOAD_CHUNK_FAILED",
          `Presigned chunk PUT failed (HTTP ${res.status}): ${redactString(text.slice(0, 300))}`,
          {
            method: "PUT",
            path: parsed.pathname,
            remediation:
              "Verify file size and upload operation expiration; re-reserve the asset if the presigned URL expired.",
          },
        );

        const isTransientStatus = res.status === 429 || res.status >= 500;
        if (isTransientStatus && attempt < this.maxChunkPutRetries) {
          const retryAfter = Number.parseInt(res.headers.get("retry-after") ?? "0", 10);
          const delayMs =
            res.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(retryAfter, 60) * 1000
              : INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1);
          await this.sleepImpl(delayMs);
          lastError = chunkErr;
          continue;
        }
        throw chunkErr;
      } catch (err) {
        lastError = err;
        if (err instanceof AscApiError) {
          throw err;
        }
        if (attempt < this.maxChunkPutRetries) {
          await this.sleepImpl(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1));
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new AscApiError(
          0,
          "UPLOAD_CHUNK_NETWORK_ERROR",
          `Network error during presigned chunk PUT (${parsed.pathname}): ${msg}`,
          {
            method: "PUT",
            path: parsed.pathname,
            remediation:
              "Check network connectivity and retry the upload before reservation expiry.",
          },
        );
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /**
   * Fetches gzipped TSV reports (/v1/salesReports, /v1/financeReports) safely,
   * decompressing automatically, retrying transient 429/5xx/network errors on GET,
   * and returning plain UTF-8 TSV text.
   */
  async getGzippedReport(
    path: string,
    query: Record<string, string | number | boolean | undefined>,
  ): Promise<{ status: number; tsv: string; wasGzipped: boolean }> {
    const url = this.resolveApiUrl(path, query);
    const maxAttempts = this.maxGetRetries;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await this.enforceRateLimit();
      const token = await this.tokenManager.getToken(attempt > 1);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.defaultTimeoutMs);
      try {
        const res = await this.fetchImpl(url, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/a-gzip, application/json",
          },
          redirect: "manual",
          signal: controller.signal,
        });
        this.recordUpstreamRateLimit(res.headers.get("x-rate-limit"));

        if (res.status >= 300 && res.status < 400) {
          throw new RedirectBlockedError(res.status, "GET", path);
        }

        if (res.status === 429) {
          const retryAfter = Number.parseInt(res.headers.get("retry-after") ?? "2", 10);
          const safeWait =
            Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 60) : 2;
          const err = new RateLimitError(safeWait, "GET", path);
          if (attempt < maxAttempts) {
            await this.sleepImpl(safeWait * 1000);
            lastError = err;
            continue;
          }
          throw err;
        }

        const bytes = Buffer.from(await res.arrayBuffer());
        if (!res.ok) {
          const text = isGzipBuffer(bytes)
            ? (await decompressGzipBounded(bytes, this.maxReportUncompressedBytes, path)).toString(
                "utf8",
              )
            : bytes.toString("utf8");
          const apiErr = translateAscHttpError(res.status, "GET", path, text);
          if (res.status >= 500 && attempt < maxAttempts) {
            await this.sleepImpl(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1));
            lastError = apiErr;
            continue;
          }
          throw apiErr;
        }

        const wasGzipped = isGzipBuffer(bytes);
        const decompressed = wasGzipped
          ? await decompressGzipBounded(bytes, this.maxReportUncompressedBytes, path)
          : bytes;
        const tsv = decompressed.toString("utf8");
        return { status: res.status, tsv, wasGzipped };
      } catch (err) {
        lastError = err;
        if (err instanceof AscApiError) {
          throw err;
        }
        if (attempt < maxAttempts) {
          await this.sleepImpl(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1));
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new AscApiError(0, "NETWORK_ERROR", `Network error on GET ${path}: ${msg}`, {
          method: "GET",
          path,
          remediation: "Check internet connectivity and retry.",
        });
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /**
   * Downloads an Apple presigned report segment URL (no ASC Bearer header sent to third-party storage,
   * manual HTTPS-verified redirect handling, and bounded async gzip decompression).
   */
  async downloadSignedUrlText(signedUrl: string): Promise<string> {
    let currentUrl = signedUrl;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    try {
      for (let hop = 0; hop <= MAX_SIGNED_DOWNLOAD_REDIRECTS; hop++) {
        const parsed = new URL(currentUrl);
        if (parsed.protocol !== "https:") {
          throw new AscApiError(400, "INVALID_URL", "Refused non-HTTPS report download URL.");
        }
        const res = await this.fetchImpl(currentUrl, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
        });
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get("location");
          if (!location || hop === MAX_SIGNED_DOWNLOAD_REDIRECTS) {
            throw new RedirectBlockedError(res.status, "GET", parsed.pathname);
          }
          const nextParsed = new URL(location, currentUrl);
          if (nextParsed.protocol !== "https:") {
            throw new AscApiError(
              400,
              "INVALID_URL",
              "Refused redirect from signed HTTPS report URL to non-HTTPS destination.",
            );
          }
          currentUrl = nextParsed.toString();
          continue;
        }
        const bytes = Buffer.from(await res.arrayBuffer());
        if (!res.ok) {
          throw new AscApiError(
            res.status,
            "DOWNLOAD_ERROR",
            `Signed URL download failed (${res.status}).`,
          );
        }
        const decompressed = isGzipBuffer(bytes)
          ? await decompressGzipBounded(bytes, this.maxReportUncompressedBytes, parsed.pathname)
          : bytes;
        return decompressed.toString("utf8");
      }
      throw new RedirectBlockedError(302, "GET", new URL(signedUrl).pathname);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Follows JSON:API `links.next` while enforcing maxItems, maxPages, and maxResponseChars
   * cleanly at page boundaries (NFR-04.3).
   */
  async paginate(args: {
    path: string;
    query?: Record<string, string | number | boolean | readonly (string | number)[] | undefined>;
    maxItems?: number;
    maxPages?: number;
    maxChars?: number;
    cursorUrl?: string;
  }): Promise<PaginateResult> {
    const maxItems = args.maxItems ?? 200;
    const maxPages = args.maxPages ?? 20;
    const maxChars = args.maxChars ?? 80_000;

    const items: JsonApiResource[] = [];
    const includedMap = new Map<string, JsonApiResource>();
    let pagesFetched = 0;
    let charEstimate = 0;
    let nextUrl: string | undefined = args.cursorUrl;
    let truncatedBy: PaginateResult["truncatedBy"];

    while (pagesFetched < maxPages) {
      let pagePath = args.path;
      let pageQuery = pagesFetched === 0 ? args.query : undefined;

      if (nextUrl) {
        const parsed = parseNextCursor(nextUrl, this.baseUrl);
        pagePath = parsed.path;
        pageQuery = parsed.query;
      } else if (pagesFetched === 0 && pageQuery?.limit === undefined && maxItems < 200) {
        pageQuery = { ...(pageQuery ?? {}), limit: Math.max(1, maxItems) };
      }

      const doc = await this.get<JsonApiDocument<JsonApiResource[]>>(pagePath, pageQuery);
      const pageItems = Array.isArray(doc.data) ? doc.data : [];
      const pageSizeChars = JSON.stringify(pageItems).length;

      if (pagesFetched >= 1 && charEstimate + pageSizeChars > maxChars) {
        truncatedBy = "maxChars";
        return {
          items,
          included: Array.from(includedMap.values()),
          pagesFetched,
          truncatedBy,
          nextCursor: nextUrl,
        };
      }

      pagesFetched += 1;
      for (const inc of doc.included ?? []) {
        includedMap.set(`${inc.type}:${inc.id}`, inc);
      }

      for (let i = 0; i < pageItems.length; i++) {
        const item = pageItems[i];
        if (!item) continue;
        items.push(item);
        if (items.length >= maxItems) {
          const droppedOnThisPage = i < pageItems.length - 1;
          truncatedBy = droppedOnThisPage || doc.links?.next ? "maxItems" : undefined;
          return {
            items,
            included: Array.from(includedMap.values()),
            pagesFetched,
            truncatedBy,
            nextCursor: droppedOnThisPage ? undefined : doc.links?.next,
          };
        }
      }

      charEstimate += pageSizeChars;
      nextUrl = doc.links?.next;
      if (!nextUrl) break;
    }

    if (nextUrl) {
      truncatedBy = "maxPages";
    }

    return {
      items,
      included: Array.from(includedMap.values()),
      pagesFetched,
      truncatedBy,
      nextCursor: nextUrl,
    };
  }
}

export function parseNextCursor(
  cursorUrl: string,
  expectedOrigin: string,
): { path: string; query: Record<string, string> } {
  let parsed: URL;
  try {
    parsed = new URL(cursorUrl);
  } catch {
    throw new AscApiError(400, "INVALID_CURSOR", "Invalid pagination cursor URL.");
  }
  const expected = new URL(expectedOrigin);
  if (parsed.origin !== expected.origin) {
    throw new AscApiError(
      400,
      "CURSOR_ORIGIN_MISMATCH",
      `Refused pagination cursor pointing to unexpected origin '${parsed.origin}'.`,
    );
  }
  if (!/^\/v[1-4]\//.test(parsed.pathname)) {
    throw new AscApiError(
      400,
      "INVALID_CURSOR_PATH",
      "Pagination cursor path must start with /v1/-/v4/.",
    );
  }
  const query: Record<string, string> = {};
  parsed.searchParams.forEach((value, key) => {
    query[key] = value;
  });
  return { path: parsed.pathname, query };
}
