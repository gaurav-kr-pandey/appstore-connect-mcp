/**
 * Downloads Apple's official App Store Connect OpenAPI specification zip,
 * extracts spec/openapi.oas.json, and regenerates src/openapi/schema-index.json.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SPEC_DIR = resolve(ROOT, "spec");
const ZIP_PATH = resolve(SPEC_DIR, "asc-openapi.zip");
const SPEC_URL =
  "https://developer.apple.com/sample-code/app-store-connect/app-store-connect-openapi-specification.zip";

mkdirSync(SPEC_DIR, { recursive: true });
console.log(`Downloading official Apple OpenAPI spec from ${SPEC_URL}...`);
execFileSync("curl", ["-fsSL", "-o", ZIP_PATH, SPEC_URL], { stdio: "inherit" });
execFileSync("unzip", ["-o", "-j", ZIP_PATH, "openapi.oas.json", "-d", SPEC_DIR], {
  stdio: "inherit",
});
execFileSync("npx", ["tsx", resolve(ROOT, "scripts/generate-openapi-index.ts")], {
  stdio: "inherit",
});
