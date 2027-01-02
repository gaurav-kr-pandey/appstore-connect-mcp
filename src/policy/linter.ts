// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { DEFAULT_POLICY_CONFIG, type PolicyConfig } from "./config.js";

export type LintSeverity = "error" | "warning";

export interface PolicyFinding {
  severity: LintSeverity;
  guideline: string;
  rule: string;
  locale: string;
  field: string;
  message: string;
  matched?: string;
}

export interface LocaleMetadataInput {
  locale: string;
  name?: string | null;
  subtitle?: string | null;
  keywords?: string | null;
  promotionalText?: string | null;
  description?: string | null;
  whatsNew?: string | null;
  marketingUrl?: string | null;
  supportUrl?: string | null;
  privacyPolicyUrl?: string | null;
}

export interface LintResult {
  passed: boolean;
  errorCount: number;
  warningCount: number;
  findings: PolicyFinding[];
}

export const APPLE_FIELD_LIMITS = {
  name: 30,
  subtitle: 30,
  keywords: 100,
  promotionalText: 170,
  description: 4000,
  whatsNew: 4000,
} as const;

const APPLE_TRADEMARKS = [
  "mac",
  "macos",
  "macbook",
  "imac",
  "apple",
  "iphone",
  "ipad",
  "ipados",
  "icloud",
  "quicktime",
  "facetime",
  "app store",
  "apple watch",
  "watchos",
  "vision pro",
  "visionos",
  "airpods",
  "itunes",
];

const GUIDELINE_237_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  {
    label: "currency symbol/price",
    regex:
      /(?:[$€£¥₹]\s*\d+(?:[.,]\d{1,2})?|\b\d+(?:[.,]\d{1,2})?\s*(?:usd|eur|gbp|jpy|inr|cad|aud)\b)/i,
  },
  {
    label: "free/trial/discount/subscription price claim (EN)",
    regex:
      /\b(?:free|free\s+trial|trial|discount|discounted|on\s+sale|sale|cheap|cheapest|no\s+subscription|zero\s+subscription|one[\s-]time\s+purchase|pay\s+once)\b/i,
  },
  {
    label: "free/subscription price claim (EU languages)",
    regex:
      /\b(?:gratis|gratuit|gratuite|grátis|kostenlos|gratuito|gratuita|sin\s+suscripci[oó]n|sans\s+abonnement|ohne\s+abo)\b/i,
  },
  {
    label: "free/subscription price claim (CJK)",
    regex: /(?:無料|免费|무료|サブスク|无订阅|구독)/,
  },
];

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Builds a Unicode- and symbol-safe token-boundary regex so terms containing non-ASCII letters
 * or punctuation (e.g. "Übersetzung", "C++", ".NET") match cleanly without false substrings.
 */
function buildTermBoundaryRegex(term: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(term)}(?![\\p{L}\\p{N}])`, "iu");
}

const COMPILED_APPLE_TRADEMARKS: ReadonlyArray<{ tm: string; regex: RegExp }> =
  APPLE_TRADEMARKS.map((tm) => ({
    tm,
    regex: buildTermBoundaryRegex(tm),
  }));

function tokenizeKeywords(raw: string): string[] {
  return raw
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
}

function tokenizeWords(raw: string): Set<string> {
  const words = raw
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 2);
  return new Set(words);
}

/**
 * Compares dotted numeric OS versions (e.g. "26.5" vs "15.0").
 * Returns >0 if a > b, <0 if a < b, 0 if equal.
 */
export function compareOsVersion(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

export function lintLocaleMetadata(
  locales: LocaleMetadataInput[],
  policy: PolicyConfig = DEFAULT_POLICY_CONFIG,
): LintResult {
  const findings: PolicyFinding[] = [];
  const allowedTrademarks = new Set(policy.allowedAppleTrademarks.map((t) => t.toLowerCase()));
  const compiledCompetitors = policy.competitorKeywords.map((comp) => ({
    comp,
    regex: buildTermBoundaryRegex(comp),
  }));
  const compiledTypos = policy.forbiddenBrandTypos.map((typo) => ({
    typo,
    regex: buildTermBoundaryRegex(typo),
  }));

  for (const item of locales) {
    const loc = item.locale;

    // 1. Character limits
    for (const [field, maxLen] of Object.entries(APPLE_FIELD_LIMITS) as Array<
      [keyof typeof APPLE_FIELD_LIMITS, number]
    >) {
      const value = item[field];
      if (typeof value === "string" && value.length > maxLen) {
        findings.push({
          severity: "error",
          guideline: "App Store Connect Metadata Spec",
          rule: "field_char_limit",
          locale: loc,
          field,
          message: `${field} is ${value.length} characters (Apple max: ${maxLen}).`,
        });
      }
    }

    // 2. Guideline 5.2.5 — Apple Trademarks in Name & Subtitle
    if (policy.enforceGuideline525Trademarks) {
      for (const field of ["name", "subtitle"] as const) {
        const value = item[field];
        if (!value) continue;
        for (const { tm, regex } of COMPILED_APPLE_TRADEMARKS) {
          if (allowedTrademarks.has(tm)) continue;
          const match = value.match(regex);
          if (match) {
            findings.push({
              severity: "error",
              guideline: "Guideline 5.2.5 (Intellectual Property)",
              rule: "apple_trademark_in_title_or_subtitle",
              locale: loc,
              field,
              matched: match[0],
              message: `Found Apple trademark '${match[0]}' in ${field}. Apple routinely rejects apps using 'Mac', 'Apple', 'iPhone', etc. in app names or subtitles.`,
            });
          }
        }
      }
    }

    // 3. Guideline 5.2.1 — Competitor Trademarks
    if (compiledCompetitors.length > 0) {
      for (const field of ["name", "subtitle", "keywords"] as const) {
        const value = item[field];
        if (!value) continue;
        for (const { regex } of compiledCompetitors) {
          const match = value.match(regex);
          if (match) {
            findings.push({
              severity: "error",
              guideline: "Guideline 5.2.1 / 4.1 (Competitor Trademarks)",
              rule: "competitor_trademark",
              locale: loc,
              field,
              matched: match[0],
              message: `Found competitor trademark '${match[0]}' in ${field}. Remove third-party brand names from store metadata.`,
            });
          }
        }
      }
    }

    // 4. Guideline 2.3.7 — Price / Free / Discount / Trial references in metadata
    if (policy.enforceGuideline237NoPriceInMetadata) {
      for (const field of ["name", "subtitle", "keywords", "promotionalText"] as const) {
        const value = item[field];
        if (!value) continue;
        for (const pat of GUIDELINE_237_PATTERNS) {
          const match = value.match(pat.regex);
          if (match) {
            findings.push({
              severity: "error",
              guideline: "Guideline 2.3.7 (Accurate Metadata)",
              rule: "price_or_free_reference_in_metadata",
              locale: loc,
              field,
              matched: match[0],
              message: `Found ${pat.label} ('${match[0]}') in ${field}. Apple prohibits price, 'free', 'trial', or discount references outside Description/in-app paywalls.`,
            });
          }
        }
      }
    }

    // 5. Forbidden / deprecated brand spelling typos
    if (compiledTypos.length > 0) {
      for (const field of [
        "name",
        "subtitle",
        "keywords",
        "promotionalText",
        "description",
        "whatsNew",
      ] as const) {
        const value = item[field];
        if (!value) continue;
        for (const { regex } of compiledTypos) {
          const match = value.match(regex);
          if (match) {
            findings.push({
              severity: "error",
              guideline: "Brand Consistency Policy",
              rule: "forbidden_brand_typo",
              locale: loc,
              field,
              matched: match[0],
              message: `Found deprecated/misspelled brand string '${match[0]}' in ${field}${policy.canonicalBrandName ? ` (expected '${policy.canonicalBrandName}')` : ""}.`,
            });
          }
        }
      }
    }

    // 6. Keyword hygiene: spaces after commas & duplicate tokens across Name + Subtitle + Keywords
    if (typeof item.keywords === "string" && item.keywords.length > 0) {
      if (/,\s+/.test(item.keywords)) {
        findings.push({
          severity: "warning",
          guideline: "ASO Best Practice",
          rule: "keyword_spaces_after_comma",
          locale: loc,
          field: "keywords",
          message:
            "Remove spaces after commas in keywords to reclaim characters within Apple's 100-character budget.",
        });
      }

      const kwTokens = tokenizeKeywords(item.keywords);
      const seenKw = new Set<string>();
      const titleSubWords = new Set<string>([
        ...(item.name ? tokenizeWords(item.name) : []),
        ...(item.subtitle ? tokenizeWords(item.subtitle) : []),
      ]);

      for (const tok of kwTokens) {
        if (seenKw.has(tok)) {
          findings.push({
            severity: "warning",
            guideline: "ASO Best Practice",
            rule: "duplicate_keyword_token",
            locale: loc,
            field: "keywords",
            matched: tok,
            message: `Duplicate keyword token '${tok}' wastes character budget.`,
          });
        }
        seenKw.add(tok);

        if (titleSubWords.has(tok)) {
          findings.push({
            severity: "warning",
            guideline: "ASO Best Practice",
            rule: "keyword_repeats_title_or_subtitle",
            locale: loc,
            field: "keywords",
            matched: tok,
            message: `Keyword '${tok}' already appears in App Name or Subtitle (Apple indexes those automatically).`,
          });
        }
      }
    }

    // 7. URL sanity (HTTPS recommended)
    for (const urlField of ["marketingUrl", "supportUrl", "privacyPolicyUrl"] as const) {
      const u = item[urlField];
      if (typeof u === "string" && u.trim() !== "") {
        if (!/^https:\/\//i.test(u.trim())) {
          findings.push({
            severity: "warning",
            guideline: "Storefront Trust & ATS",
            rule: "non_https_url",
            locale: loc,
            field: urlField,
            matched: u,
            message: `${urlField} should use HTTPS ('${u}').`,
          });
        }
      }
    }
  }

  const errorCount = findings.filter((f) => f.severity === "error").length;
  const warningCount = findings.filter((f) => f.severity === "warning").length;

  return {
    passed: errorCount === 0,
    errorCount,
    warningCount,
    findings,
  };
}
