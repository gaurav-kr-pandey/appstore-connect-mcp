import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_POLICY_CONFIG,
  loadPolicyConfig,
  PolicyConfigSchema,
} from "../src/policy/config.js";
import { compareOsVersion, lintLocaleMetadata } from "../src/policy/linter.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("Apple Review Policy & ASO Linter", () => {
  it("passes clean compliant storefront metadata with zero errors", () => {
    const result = lintLocaleMetadata([
      {
        locale: "en-US",
        name: "ClipCraft Studio",
        subtitle: "4K Video & Audio Capture",
        keywords: "screen,recorder,webcam,tutorial,demo,presenter",
        promotionalText: "Record crisp 4K demos with system audio and camera overlays.",
        description:
          "ClipCraft Studio works natively on macOS and includes a 30-day free trial with a one-time $14.99 unlock.",
        marketingUrl: "https://example.com/clipcraft",
        supportUrl: "https://example.com/support",
        privacyPolicyUrl: "https://example.com/privacy",
      },
    ]);

    expect(result.passed).toBe(true);
    expect(result.errorCount).toBe(0);
    expect(result.warningCount).toBe(0);
  });

  it("blocks Guideline 5.2.5 Apple trademarks in Name/Subtitle while allowing Description and explicit opt-outs", () => {
    const bad = lintLocaleMetadata([
      {
        locale: "en-US",
        name: "ClipCraft for Mac",
        subtitle: "Best macOS Apple Recorder",
        description: "Built specifically for macOS and Apple Silicon.",
      },
    ]);

    expect(bad.passed).toBe(false);
    const rules = bad.findings.filter((f) => f.rule === "apple_trademark_in_title_or_subtitle");
    expect(rules.some((f) => f.field === "name" && f.matched?.toLowerCase() === "mac")).toBe(true);
    expect(rules.some((f) => f.field === "subtitle" && f.matched?.toLowerCase() === "macos")).toBe(
      true,
    );
    expect(rules.some((f) => f.field === "description")).toBe(false);

    // Explicit allowlist respected
    const optedIn = lintLocaleMetadata(
      [{ locale: "en-US", name: "ClipCraft for Mac" }],
      PolicyConfigSchema.parse({ allowedAppleTrademarks: ["Mac"] }),
    );
    expect(optedIn.passed).toBe(true);
  });

  it("blocks Guideline 2.3.7 prices, 'free', 'trial', and multilingual claims outside Description", () => {
    const result = lintLocaleMetadata([
      {
        locale: "en-US",
        name: "ClipCraft Free",
        subtitle: "Only $14.99 No Subscription",
        keywords: "screen,capture,trial,discount",
        promotionalText: "Start a 30-day free trial today!",
      },
      {
        locale: "de-DE",
        subtitle: "Kostenlos testen",
      },
      {
        locale: "ja",
        subtitle: "無料で画面録画",
      },
      {
        locale: "zh-Hans",
        keywords: "录屏,免费",
      },
      {
        locale: "ko",
        subtitle: "무료 화면 녹화",
      },
    ]);

    expect(result.passed).toBe(false);
    const g237 = result.findings.filter((f) => f.rule === "price_or_free_reference_in_metadata");
    // Reports both '$14.99' AND 'No Subscription' on en-US subtitle (9 total findings across 5 locales)
    expect(g237.length).toBe(9);
    const enSubMatches = g237
      .filter((f) => f.locale === "en-US" && f.field === "subtitle")
      .map((f) => f.matched);
    expect(enSubMatches).toEqual(["$14.99", "No Subscription"]);
  });

  it("matches Unicode and symbol-bounded competitor keywords and brand typos (e.g. C++, .NET, Übersetzung)", () => {
    const policy = PolicyConfigSchema.parse({
      canonicalBrandName: "ClipCraft",
      competitorKeywords: ["C++", ".NET", "Übersetzung"],
      forbiddenBrandTypos: ["Clip+Craft"],
    });
    const res = lintLocaleMetadata(
      [
        {
          locale: "de-DE",
          name: "Studio C++ & .NET",
          subtitle: "Live Übersetzung",
          description: "Willkommen bei Clip+Craft Studio.",
        },
      ],
      policy,
    );
    expect(res.passed).toBe(false);
    const matched = res.findings.map((f) => f.matched);
    expect(matched).toEqual(expect.arrayContaining(["C++", ".NET", "Übersetzung", "Clip+Craft"]));
  });

  it("enforces Guideline 5.2.1 competitors, forbidden brand typos, field character limits, ASO keyword hygiene, and HTTPS URLs", () => {
    const policy = PolicyConfigSchema.parse({
      canonicalBrandName: "ClipCraft",
      forbiddenBrandTypos: ["ClipCraftr"],
      competitorKeywords: ["Loom", "ScreenStudio"],
    });

    const result = lintLocaleMetadata(
      [
        {
          locale: "en-US",
          name: "ClipCraft — The Ultra Long App Name Over 30 Chars",
          subtitle: "Video Capture",
          keywords: "video, capture, loom, screen, screen",
          description: "Welcome to ClipCraftr!",
          supportUrl: "http://example.com/support",
        },
      ],
      policy,
    );

    expect(result.passed).toBe(false);
    const ruleSet = new Set(result.findings.map((f) => f.rule));
    expect(ruleSet.has("field_char_limit")).toBe(true);
    expect(ruleSet.has("competitor_trademark")).toBe(true);
    expect(ruleSet.has("forbidden_brand_typo")).toBe(true);
    expect(ruleSet.has("keyword_spaces_after_comma")).toBe(true);
    expect(ruleSet.has("duplicate_keyword_token")).toBe(true);
    expect(ruleSet.has("keyword_repeats_title_or_subtitle")).toBe(true);
    expect(ruleSet.has("non_https_url")).toBe(true);
  });

  it("compares dotted OS versions numerically (catching 26.5 > 15.0 regressions)", () => {
    expect(compareOsVersion("26.5", "15.0")).toBeGreaterThan(0);
    expect(compareOsVersion("15.0", "15.0.0")).toBe(0);
    expect(compareOsVersion("14.6", "15.0")).toBeLessThan(0);
    expect(compareOsVersion("15.2.1", "15.2")).toBeGreaterThan(0);
  });

  it("loads valid .asc-policy.json and rejects unknown keys strictly", () => {
    const dir = mkdtempSync(join(tmpdir(), "asc-policy-test-"));
    tempDirs.push(dir);
    const validPath = join(dir, ".asc-policy.json");
    writeFileSync(
      validPath,
      JSON.stringify({
        defaultPlatform: "MAC_OS",
        minOsVersionFloor: "15.0",
        competitorKeywords: ["CompetitorX"],
      }),
    );

    const loaded = loadPolicyConfig(validPath);
    expect(loaded.sourcePath).toBe(validPath);
    expect(loaded.policy.minOsVersionFloor).toBe("15.0");
    expect(loaded.policy.enforceGuideline525Trademarks).toBe(true);

    const invalidPath = join(dir, "bad-policy.json");
    writeFileSync(invalidPath, JSON.stringify({ unknownField: 123 }));
    expect(() => loadPolicyConfig(invalidPath)).toThrow(/Invalid policy config/);

    const fallback = loadPolicyConfig(invalidPath, { allowFallbackOnError: true });
    expect(fallback.policy).toEqual(DEFAULT_POLICY_CONFIG);
    expect(fallback.warning).toMatch(/Invalid policy config[\s\S]*falling back/i);

    const missing = loadPolicyConfig(join(dir, "does-not-exist.json"));
    expect(missing.policy).toEqual(DEFAULT_POLICY_CONFIG);
    expect(missing.warning).toMatch(/not found/i);
  });
});
