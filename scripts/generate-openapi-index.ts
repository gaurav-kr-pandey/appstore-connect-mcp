/**
 * Generates a compact, deterministic OpenAPI index (src/openapi/schema-index.json)
 * from Apple's official App Store Connect OpenAPI specification (spec/openapi.oas.json).
 *
 * Usage:
 *   tsx scripts/generate-openapi-index.ts          # regenerate index
 *   tsx scripts/generate-openapi-index.ts --check  # verify committed index matches spec (if present) and is valid
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SPEC_PATH = resolve(ROOT, "spec/openapi.oas.json");
const OUT_PATH = resolve(ROOT, "src/openapi/schema-index.json");

const HTTP_METHODS = ["get", "post", "patch", "delete"] as const;

interface RawParam {
  name?: string;
  in?: string;
  required?: boolean;
  schema?: { enum?: string[]; type?: string; items?: { enum?: string[]; type?: string } };
}

interface IndexedParam {
  name: string;
  in: string;
  required?: boolean;
  enum?: string[];
}

interface IndexedOp {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  operationId: string;
  deprecated?: boolean;
  params?: IndexedParam[];
  hasBody?: boolean;
  responseContentTypes?: string[];
}

interface SchemaIndex {
  specVersion: string;
  operationCount: number;
  operations: IndexedOp[];
}

function buildIndex(rawSpec: Record<string, unknown>): SchemaIndex {
  const info = (rawSpec.info ?? {}) as { version?: string };
  const paths = (rawSpec.paths ?? {}) as Record<string, Record<string, unknown>>;
  const operations: IndexedOp[] = [];

  for (const rawPath of Object.keys(paths).sort()) {
    if (!/^\/v[1-4]\//.test(rawPath)) continue;
    const pathObj = paths[rawPath] ?? {};
    const pathLevelParams = (
      Array.isArray(pathObj.parameters) ? pathObj.parameters : []
    ) as RawParam[];

    for (const m of HTTP_METHODS) {
      const op = pathObj[m] as Record<string, unknown> | undefined;
      if (!op || typeof op !== "object") continue;

      const opParams = (Array.isArray(op.parameters) ? op.parameters : []) as RawParam[];
      const mergedParams = new Map<string, IndexedParam>();
      for (const p of [...pathLevelParams, ...opParams]) {
        if (!p.name || !p.in) continue;
        const entry: IndexedParam = { name: p.name, in: p.in };
        if (p.required) entry.required = true;
        const enumVals = p.schema?.enum ?? p.schema?.items?.enum;
        if (Array.isArray(enumVals) && enumVals.length > 0 && enumVals.length <= 40) {
          entry.enum = enumVals.map(String);
        }
        mergedParams.set(`${p.in}:${p.name}`, entry);
      }

      const responses = (op.responses ?? {}) as Record<
        string,
        { content?: Record<string, unknown> }
      >;
      const okResp = responses["200"] ?? responses["201"] ?? responses["204"];
      const contentTypes = okResp?.content ? Object.keys(okResp.content).sort() : undefined;

      const sortedParams = Array.from(mergedParams.values()).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      const indexed: IndexedOp = {
        method: m.toUpperCase() as IndexedOp["method"],
        path: rawPath,
        operationId: String(op.operationId ?? `${m}_${rawPath}`),
      };
      if (sortedParams.length > 0) indexed.params = sortedParams;
      if (op.deprecated === true) indexed.deprecated = true;
      if (op.requestBody) indexed.hasBody = true;
      if (contentTypes?.some((ct) => ct !== "application/json")) {
        indexed.responseContentTypes = contentTypes;
      }

      operations.push(indexed);
    }
  }

  return {
    specVersion: String(info.version ?? "unknown"),
    operationCount: operations.length,
    operations,
  };
}

const isCheck = process.argv.includes("--check");

if (isCheck) {
  if (!existsSync(OUT_PATH)) {
    console.error(`Missing ${OUT_PATH}. Run 'npm run update:openapi' first.`);
    process.exit(1);
  }
  const existing = JSON.parse(readFileSync(OUT_PATH, "utf8")) as SchemaIndex;
  if (
    !existing.specVersion ||
    !Array.isArray(existing.operations) ||
    existing.operations.length < 100
  ) {
    console.error(
      `Invalid or truncated OpenAPI index in ${OUT_PATH} (${existing.operations?.length ?? 0} ops).`,
    );
    process.exit(1);
  }
  if (existing.operationCount !== existing.operations.length) {
    console.error("OpenAPI index operationCount mismatch.");
    process.exit(1);
  }
  if (existsSync(SPEC_PATH)) {
    const regenerated = buildIndex(
      JSON.parse(readFileSync(SPEC_PATH, "utf8")) as Record<string, unknown>,
    );
    if (JSON.stringify(regenerated) !== JSON.stringify(existing)) {
      console.error(
        "src/openapi/schema-index.json is out of sync with spec/openapi.oas.json. Run 'tsx scripts/generate-openapi-index.ts'.",
      );
      process.exit(1);
    }
  }
  console.log(
    `OpenAPI index valid: Apple ASC API v${existing.specVersion} (${existing.operationCount} operations).`,
  );
  process.exit(0);
}

if (!existsSync(SPEC_PATH)) {
  console.error(
    `Missing ${SPEC_PATH}. Run 'npm run update:openapi' to download Apple's official OpenAPI spec.`,
  );
  process.exit(1);
}

const raw = JSON.parse(readFileSync(SPEC_PATH, "utf8")) as Record<string, unknown>;
const index = buildIndex(raw);
mkdirSync(dirname(OUT_PATH), { recursive: true });
writeFileSync(OUT_PATH, `${JSON.stringify(index)}\n`, "utf8");
console.log(
  `Generated ${OUT_PATH}: Apple ASC API v${index.specVersion} (${index.operationCount} operations).`,
);
