/**
 * Public Open-Source Hygiene Scanner (NFR-10)
 *
 * Ensures zero private keys, personal emails/phone numbers, local user paths,
 * secret tokens, tracked secret config files, or personal git commit emails
 * ever enter the public repository.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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
const EXTENSIONLESS_TEXT = new Set(["LICENSE", "NOTICE", "CODEOWNERS", ".env.example"]);

const FORBIDDEN_PATTERNS = [
  {
    name: "Real PEM private key material",
    regex: /-----BEGIN (?:EC |RSA )?PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=]{24,}/,
  },
  {
    name: "Personal email address (Gmail/Yahoo/iCloud/Outlook/Hotmail)",
    regex:
      /\b[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9.-]+\.)?(?:gmail\.com|yahoo\.com|hotmail\.com|icloud\.com|outlook\.com)\b/i,
  },
  {
    name: "Hardcoded Apple AuthKey filename with real 10-char ID",
    regex: /AuthKey_(?!XXXXXXXXXX|TESTKEY123|0000000000)[A-Z0-9]{10}\.p8\b/,
  },
  {
    name: "Direct undocumented Apple Iris web API URL",
    match: (text) => text.toLowerCase().includes("appstoreconnect.apple.com/iris/"),
  },
  {
    name: "Hardcoded bearer / GitHub / npm / cloud secret token",
    regex:
      /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|npm_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|sk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})\b/,
  },
  {
    name: "Hardcoded personal macOS/Windows home directory path",
    regex:
      /(?:\/Users\/(?!you\b|username\b|example\b)[A-Za-z0-9._-]+\/|C:\\Users\\(?!you\b|username\b|example\b)[A-Za-z0-9._-]+\\)/,
  },
];

const FORBIDDEN_TRACKED_FILE_PATTERNS = [
  /^\.env(?!\.example$)/,
  /\.p8$/i,
  /\.p12$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.asc-policy\.json$/i,
  /\.jsonl$/i,
  /^\.npmrc$/,
  /(?:^|\/)claude_desktop_config\.json$/,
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
      if (TEXT_EXTS.has(ext) || EXTENSIONLESS_TEXT.has(entry)) {
        acc.push({ full, rel });
      }
    }
  }
  return acc;
}

const files = walk(ROOT);
const findings = [];

const REQUIRED_COPYRIGHT =
  "Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)";
const REQUIRED_SPDX = "SPDX-License-Identifier: Apache-2.0";

// 1. Scan all repository text files + enforce per-file Copyright/SPDX headers on src/**/*.ts
for (const { full, rel } of files) {
  if (rel === "scripts/check-public-hygiene.mjs") continue;
  const content = readFileSync(full, "utf8");
  for (const rule of FORBIDDEN_PATTERNS) {
    const hit = rule.match ? rule.match(content) : rule.regex.test(content);
    if (hit) {
      findings.push(`${rel}: matched forbidden pattern [${rule.name}]`);
    }
  }

  const normalizedRel = rel.replace(/\\/g, "/");
  if (normalizedRel.startsWith("src/") && normalizedRel.endsWith(".ts")) {
    const headerSlice = content.slice(0, 320);
    if (!headerSlice.includes(REQUIRED_COPYRIGHT) || !headerSlice.includes(REQUIRED_SPDX)) {
      findings.push(
        `${rel}: missing mandatory Copyright & SPDX-License-Identifier: Apache-2.0 header`,
      );
    }
  }
}

// 2. Scan git tracked files and git commit author/committer emails (if inside a git repo)
if (existsSync(resolve(ROOT, ".git"))) {
  try {
    const tracked = execFileSync("git", ["-C", ROOT, "ls-files"], { encoding: "utf8" })
      .split(/\r?\n/)
      .filter(Boolean);
    for (const rel of tracked) {
      for (const pat of FORBIDDEN_TRACKED_FILE_PATTERNS) {
        if (pat.test(rel)) {
          findings.push(`git tracked file '${rel}' matches forbidden secret/config pattern`);
        }
      }
    }

    const logLines = execFileSync("git", ["-C", ROOT, "log", "--all", "--format=%h %ae %ce"], {
      encoding: "utf8",
    })
      .split(/\r?\n/)
      .filter(Boolean);
    const personalEmailRe =
      /@(?:[A-Za-z0-9.-]+\.)?(?:gmail\.com|yahoo\.com|hotmail\.com|icloud\.com|outlook\.com)\b/i;
    for (const line of logLines) {
      if (personalEmailRe.test(line)) {
        findings.push(
          `git commit history contains personal email (${line.split(" ")[0]}). Use a GitHub noreply email before pushing publicly.`,
        );
      }
    }
  } catch {
    // Non-git environment (e.g. extracted tarball)
  }
}

if (findings.length > 0) {
  console.error("Public repository hygiene check FAILED:");
  for (const f of findings) {
    console.error(`  - ${f}`);
  }
  process.exit(1);
}

console.log(
  `Public hygiene check passed (${files.length} files + git history scanned, 0 violations).`,
);
