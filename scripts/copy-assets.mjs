import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const indexSrc = resolve(root, "src/openapi/schema-index.json");
const indexDst = resolve(root, "dist/openapi/schema-index.json");
if (existsSync(indexSrc)) {
  mkdirSync(dirname(indexDst), { recursive: true });
  copyFileSync(indexSrc, indexDst);
}

const binPath = resolve(root, "dist/index.js");
if (existsSync(binPath)) {
  chmodSync(binPath, 0o755);
}
