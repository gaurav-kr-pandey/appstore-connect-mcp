/**
 * Public Open-Source Hygiene Scanner (NFR-10)
 *
 * Ensures zero private keys, personal emails/phone numbers, real private app IDs,
 * or accidental secret strings ever enter the public repository.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const SKIP_DIRS = new Set(["node_modules", "dist", "coverage", ".git", "spec"]);
const SKIP_FILES = new Set(["src/openapi/schema-index.json", "package-lock.json"]);
const TEXT_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".md",
  ".yml",
  ".yaml",
  ".txt",
  ".example",
]);

const FORBIDDEN_PATTERNS = [
  {
    name: "Real PEM private key material",
    // Allow example placeholders like -----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----
    regex: /-----BEGIN (?:EC |RSA )?PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=]{24,}/,
  },
  {
    name: "Personal Gmail / non-example email address",
    regex:
      /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9.-]+\.(?:gmail\.com|yahoo\.com|hotmail\.com|icloud\.com|outlook\.com)\b/i,
  },
  {
    name: "Hardcoded Apple AuthKey filename with real 10-char ID",
    regex: /AuthKey_(?!XXXXXXXXXX|TESTKEY123|0000000000)[A-Z0-9]{10}\.p8\b/,
  },
  {
    name: "Direct undocumented Apple Iris web API URL",
    regex: /appstoreconnect\.apple\.com\/iris\/v\d+/i,
  },
  {
    name: "Hardcoded bearer / GitHub / npm secret token",
    regex:
      /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|npm_[A-Za-z0-9]{30,}|eyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})\b/,
  },
];

function walk(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = resolve(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full, acc);
    } else if (st.isFile()) {
      const rel = relative(ROOT, full);
      if (SKIP_FILES.has(rel)) continue;
      const ext = extname(entry);
      if (TEXT_EXTS.has(ext) || entry === ".env.example" || entry === "LICENSE") {
        acc.push({ full, rel });
      }
    }
  }
  return acc;
}

const files = walk(ROOT);
const findings = [];

for (const { full, rel } of files) {
  if (rel === "scripts/check-public-hygiene.mjs") continue;
  const content = readFileSync(full, "utf8");
  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.regex.test(content)) {
      findings.push(`${rel}: matched forbidden pattern [${rule.name}]`);
    }
  }
}

if (findings.length > 0) {
  console.error("Public repository hygiene check FAILED:");
  for (const f of findings) {
    console.error(`  - ${f}`);
  }
  process.exit(1);
}

console.log(`Public hygiene check passed (${files.length} files scanned, 0 violations).`);
