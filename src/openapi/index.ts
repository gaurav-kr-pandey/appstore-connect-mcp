// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { HttpMethod } from "../client/http.js";

export interface IndexedParam {
  name: string;
  in: string;
  required?: boolean;
  enum?: string[];
}

export interface IndexedOperation {
  method: HttpMethod;
  path: string;
  operationId: string;
  deprecated?: boolean;
  params: IndexedParam[];
  hasBody?: boolean;
  responseContentTypes?: string[];
}

export interface OpenApiIndex {
  specVersion: string;
  operationCount: number;
  operations: IndexedOperation[];
}

interface CompiledOp {
  op: IndexedOperation;
  regex: RegExp;
  segments: string[];
  lowerPath: string;
  lowerHaystack: string;
}

const FILE_RESPONSE_REDIRECTS: Record<string, string> = {
  "/v1/salesReports": "asc_get_sales_report",
  "/v1/financeReports": "asc_get_finance_report",
};

let cachedIndex: OpenApiIndex | null = null;
let cachedCompiled: CompiledOp[] | null = null;

function templateToRegex(templatePath: string): RegExp {
  const escaped = templatePath
    .split("/")
    .map((seg) =>
      seg.startsWith("{") && seg.endsWith("}")
        ? "[^/]+"
        : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    )
    .join("/");
  return new RegExp(`^${escaped}$`);
}

export function loadOpenApiIndex(): OpenApiIndex {
  if (cachedIndex) return cachedIndex;
  const here = dirname(fileURLToPath(import.meta.url));
  const indexPath = resolve(here, "schema-index.json");
  const raw = JSON.parse(readFileSync(indexPath, "utf8")) as OpenApiIndex;
  for (const op of raw.operations) {
    if (!Array.isArray(op.params)) {
      op.params = [];
    }
  }
  cachedIndex = raw;
  return cachedIndex;
}

function getCompiledOps(): CompiledOp[] {
  if (cachedCompiled) return cachedCompiled;
  const idx = loadOpenApiIndex();
  cachedCompiled = idx.operations.map((op) => {
    const lowerPath = op.path.toLowerCase();
    return {
      op,
      regex: templateToRegex(op.path),
      segments: op.path.split("/").filter(Boolean),
      lowerPath,
      lowerHaystack: `${lowerPath} ${op.operationId.toLowerCase()}`,
    };
  });
  return cachedCompiled;
}

export function getSpecSummary(): { specVersion: string; operationCount: number } {
  const idx = loadOpenApiIndex();
  return { specVersion: idx.specVersion, operationCount: idx.operationCount };
}

/**
 * Validates relative App Store Connect API paths for the escape hatch (FR-12.2).
 */
export function validateApiPath(path: string): void {
  if (!/^\/v[1-4]\//.test(path)) {
    throw new Error(
      "Path must be relative and start with /v1/, /v2/, /v3/, or /v4/ (e.g. '/v1/apps').",
    );
  }
  if (/[?#]/.test(path)) {
    throw new Error("Put query parameters in the 'query' argument, not inside 'path'.");
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control bytes is intentional
  if (/[%\\\u0000-\u001f\u007f]/.test(path)) {
    throw new Error("Path contains disallowed characters (%, \\, or control characters).");
  }
  for (const seg of path.split("/").slice(1)) {
    if (seg === "") throw new Error("Path contains an empty segment ('//').");
    if (seg === "." || seg === "..")
      throw new Error("Path cannot contain '.' or '..' traversal segments.");
    if (seg.startsWith("{") || seg.endsWith("}")) {
      throw new Error(`Replace template placeholder '${seg}' in path with an actual resource ID.`);
    }
    if (!/^[A-Za-z0-9._~=+-]+$/.test(seg)) {
      throw new Error(`Path segment '${seg}' contains unsupported characters.`);
    }
  }
}

export function getTypedFileToolHint(templatePath: string): string | undefined {
  return FILE_RESPONSE_REDIRECTS[templatePath];
}

export function matchOperation(
  method: HttpMethod,
  concretePath: string,
): IndexedOperation | undefined {
  const compiled = getCompiledOps();
  return compiled.find((c) => c.op.method === method && c.regex.test(concretePath))?.op;
}

export function describeOperation(
  method: HttpMethod,
  templateOrConcretePath: string,
): IndexedOperation | undefined {
  const idx = loadOpenApiIndex();
  const exact = idx.operations.find(
    (o) => o.method === method && o.path === templateOrConcretePath,
  );
  if (exact) return exact;
  return matchOperation(method, templateOrConcretePath);
}

export function searchOperations(
  query: string,
  method?: HttpMethod,
  limit = 20,
): IndexedOperation[] {
  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (tokens.length === 0) return [];

  const compiled = getCompiledOps();
  const scored: Array<{ op: IndexedOperation; score: number }> = [];

  for (const { op, lowerPath, lowerHaystack } of compiled) {
    if (method && op.method !== method) continue;
    let score = 0;
    for (const tok of tokens) {
      if (lowerHaystack.includes(tok)) {
        score += lowerPath.includes(tok) ? 3 : 2;
      }
    }
    if (score > 0) {
      // Slightly prefer non-deprecated operations
      if (op.deprecated) score -= 0.5;
      scored.push({ op, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.op.path.localeCompare(b.op.path));
  return scored.slice(0, Math.min(limit, 50)).map((s) => s.op);
}

export function nearestOperations(path: string, limit = 5): IndexedOperation[] {
  const words = path
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !/^v\d+$/.test(w));
  if (words.length === 0) return [];
  return searchOperations(words.join(" "), undefined, limit);
}
