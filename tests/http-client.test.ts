import { generateKeyPairSync } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { AscTokenManager } from "../src/auth/jwt.js";
import {
  AscApiError,
  RateLimitError,
  RedirectBlockedError,
  translateAscHttpError,
} from "../src/client/errors.js";
import { AscHttpClient, parseNextCursor } from "../src/client/http.js";
import { parseTsvReport } from "../src/domains/growth.js";

function makeTokenManager(): AscTokenManager {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return new AscTokenManager({
    issuerId: "00000000-0000-4000-8000-000000000002",
    keyId: "HTTPTEST01",
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    privateKeySource: "env",
  });
}

function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...(headers ?? {}) },
  });
}

describe("AscHttpClient hardening", () => {
  it("blocks HTTP 3xx redirects with RedirectBlockedError and passes redirect: 'manual'", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
    );
    const client = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
    });

    await expect(client.get("/v1/apps")).rejects.toBeInstanceOf(RedirectBlockedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = (fetchMock.mock.calls[0] as unknown[] | undefined)?.[1] as RequestInit | undefined;
    expect(init?.redirect).toBe("manual");
  });

  it("retries transient 500 and 429 on GET, but NEVER retries POST/PATCH/DELETE", async () => {
    const sleepMock = vi.fn(async () => {});
    let getCalls = 0;
    const fetchGet = vi.fn(async () => {
      getCalls += 1;
      if (getCalls === 1) return jsonResponse(500, { errors: [{ title: "Internal Error" }] });
      if (getCalls === 2) {
        return jsonResponse(429, { errors: [{ title: "Rate limit" }] }, { "retry-after": "1" });
      }
      return jsonResponse(200, { data: [{ type: "apps", id: "1" }] });
    });

    const getClient = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      fetchImpl: fetchGet as unknown as typeof fetch,
      sleepImpl: sleepMock,
    });

    const doc = await getClient.get<{ data: Array<{ id: string }> }>("/v1/apps");
    expect(doc.data).toHaveLength(1);
    expect(fetchGet).toHaveBeenCalledTimes(3);
    expect(sleepMock).toHaveBeenCalledTimes(2);

    // Write methods must NEVER retry on 500 or network error
    const fetchPost500 = vi.fn(async () =>
      jsonResponse(500, { errors: [{ title: "Server Error" }] }),
    );
    const writeClient500 = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      fetchImpl: fetchPost500 as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    await expect(writeClient500.post("/v1/appStoreVersions", { data: {} })).rejects.toBeInstanceOf(
      AscApiError,
    );
    expect(fetchPost500).toHaveBeenCalledTimes(1);

    const fetchPatchNet = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    const writeClientNet = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      fetchImpl: fetchPatchNet as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    await expect(writeClientNet.patch("/v1/appStoreVersions/1", { data: {} })).rejects.toThrow(
      /Network error/,
    );
    expect(fetchPatchNet).toHaveBeenCalledTimes(1);
  });

  it("throws RateLimitError when GET exhausts all 429 retries", async () => {
    const fetch429 = vi.fn(async () =>
      jsonResponse(429, { errors: [{ title: "Rate limited" }] }, { "retry-after": "3" }),
    );
    const client = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: false,
      maxGetRetries: 2,
      fetchImpl: fetch429 as unknown as typeof fetch,
      sleepImpl: async () => {},
    });

    await expect(client.get("/v1/apps")).rejects.toBeInstanceOf(RateLimitError);
    expect(fetch429).toHaveBeenCalledTimes(2);
  });

  it("decompresses gzipped Apple TSV reports and summarizes/truncates previews cleanly", async () => {
    const rows = ["Provider\tSKU\tUnits\tDeveloper Proceeds"];
    for (let i = 1; i <= 55; i++) {
      rows.push("APPLE\tDEMO_SKU\t2\t10.50");
    }
    const rawTsv = `${rows.join("\n")}\n`;
    const gz = gzipSync(Buffer.from(rawTsv, "utf8"));

    const fetchGz = vi.fn(
      async () =>
        new Response(gz, {
          status: 200,
          headers: { "content-type": "application/a-gzip" },
        }),
    );

    const client = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: true,
      fetchImpl: fetchGz as unknown as typeof fetch,
    });

    const res = await client.getGzippedReport("/v1/salesReports", {
      "filter[vendorNumber]": "80000000",
    });
    expect(res.wasGzipped).toBe(true);
    expect(res.tsv).toContain("DEMO_SKU");

    const preview = parseTsvReport(res.tsv, 40, false);
    expect(preview.totalRows).toBe(55);
    expect(preview.previewCount).toBe(40);
    expect(preview.truncated).toBe(true);
    expect(preview.summary.totalUnits).toBe(110);
    expect(preview.summary.totalDeveloperProceeds).toBe(577.5);

    const full = parseTsvReport(res.tsv, 40, true);
    expect(full.previewCount).toBe(55);
    expect(full.truncated).toBe(false);
  });

  it("paginates cleanly across pages, enforces maxChars/maxItems without leaking dropped included resources, and rejects cross-origin cursors", async () => {
    const fetchPaged = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("cursor=page2")) {
        return jsonResponse(200, {
          data: [
            { type: "apps", id: "3", attributes: { name: "App 3" } },
            { type: "apps", id: "4", attributes: { name: "App 4" } },
          ],
          included: [{ type: "appInfos", id: "dropped-page2-inc" }],
        });
      }
      return jsonResponse(200, {
        data: [
          { type: "apps", id: "1", attributes: { name: "App 1" } },
          { type: "apps", id: "2", attributes: { name: "App 2" } },
        ],
        included: [{ type: "appInfos", id: "kept-page1-inc" }],
        links: {
          next: "https://api.appstoreconnect.apple.com/v1/apps?cursor=page2",
        },
      });
    });

    const client = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: true,
      fetchImpl: fetchPaged as unknown as typeof fetch,
    });

    const all = await client.paginate({ path: "/v1/apps", maxItems: 10 });
    expect(all.items).toHaveLength(4);
    expect(all.pagesFetched).toBe(2);
    expect(all.nextCursor).toBeUndefined();

    const capped = await client.paginate({ path: "/v1/apps", maxChars: 120 });
    expect(capped.truncatedBy).toBe("maxChars");
    expect(capped.items).toHaveLength(2);
    expect(capped.pagesFetched).toBe(1);
    expect(capped.included.map((i) => i.id)).toEqual(["kept-page1-inc"]);
    expect(capped.nextCursor).toContain("cursor=page2");

    // Mid-page maxItems truncation marks truncatedBy="maxItems" even on a single page without links.next
    const singlePageClient = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: true,
      fetchImpl: vi.fn(async () =>
        jsonResponse(200, {
          data: [
            { type: "apps", id: "1" },
            { type: "apps", id: "2" },
            { type: "apps", id: "3" },
          ],
        }),
      ) as unknown as typeof fetch,
    });
    const midSlice = await singlePageClient.paginate({ path: "/v1/apps", maxItems: 2 });
    expect(midSlice.items).toHaveLength(2);
    expect(midSlice.truncatedBy).toBe("maxItems");
    expect(midSlice.nextCursor).toBeUndefined();

    expect(() =>
      parseNextCursor(
        "https://evil.example.com/v1/apps?cursor=p2",
        "https://api.appstoreconnect.apple.com",
      ),
    ).toThrow(/unexpected origin/i);

    expect(() =>
      parseNextCursor(
        "https://api.appstoreconnect.apple.com/internal/v1/apps",
        "https://api.appstoreconnect.apple.com",
      ),
    ).toThrow(/\/v1\/-\/v4\//);
  });

  it("retries transient 500/429 on getGzippedReport and serializes concurrent rate-limiter bursts", async () => {
    const gz = gzipSync(Buffer.from("Provider\tUnits\nAPPLE\t3\n", "utf8"));
    let reportCalls = 0;
    const sleepCalls: number[] = [];
    const client = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: true,
      maxRequestsPerMinute: 3,
      fetchImpl: vi.fn(async (input: string | URL) => {
        const u = String(input);
        if (u.includes("/v1/salesReports")) {
          reportCalls += 1;
          if (reportCalls === 1) return jsonResponse(502, { errors: [{ title: "Bad Gateway" }] });
          if (reportCalls === 2) {
            return jsonResponse(429, { errors: [{ title: "Slow down" }] }, { "retry-after": "1" });
          }
          return new Response(gz, {
            status: 200,
            headers: { "content-type": "application/a-gzip" },
          });
        }
        return jsonResponse(200, { data: [] });
      }) as unknown as typeof fetch,
      sleepImpl: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const report = await client.getGzippedReport("/v1/salesReports", {
      "filter[vendorNumber]": "80000000",
    });
    expect(reportCalls).toBe(3);
    expect(report.wasGzipped).toBe(true);
    expect(report.tsv).toContain("APPLE\t3");

    // Fire 4 concurrent requests when maxRequestsPerMinute=3 -> rate limiter must serialize and throttle
    const beforeSleeps = sleepCalls.length;
    await Promise.all([
      client.get("/v1/apps"),
      client.get("/v1/apps"),
      client.get("/v1/apps"),
      client.get("/v1/apps"),
    ]);
    expect(sleepCalls.length).toBeGreaterThan(beforeSleeps);
  });

  it("refuses non-HTTPS signed report downloads and never attaches Bearer header", async () => {
    const fetchSigned = vi.fn(async () => new Response("col1\tcol2\n1\t2\n", { status: 200 }));
    const client = new AscHttpClient(makeTokenManager(), {
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: true,
      fetchImpl: fetchSigned as unknown as typeof fetch,
    });

    await expect(
      client.downloadSignedUrlText("http://insecure.example/report.tsv"),
    ).rejects.toThrow(/non-HTTPS/i);

    const text = await client.downloadSignedUrlText("https://downloads.example.com/report.tsv");
    expect(text).toContain("col1\tcol2");
    const init = (fetchSigned.mock.calls[0] as unknown[] | undefined)?.[1] as
      | RequestInit
      | undefined;
    expect(init?.headers).toBeUndefined();
  });
});

describe("Apple HTTP error translator", () => {
  it("translates 401, role-specific 403, and Apple 409 conflicts into actionable remediations", () => {
    const e401 = translateAscHttpError(401, "GET", "/v1/apps", '{"errors":[{"title":"Not Auth"}]}');
    expect(e401.options.remediation).toMatch(/asc_doctor/i);

    const e403Sales = translateAscHttpError(403, "GET", "/v1/salesReports", "{}");
    expect(e403Sales.options.remediation).toMatch(/Finance|Sales|ASC_VENDOR_NUMBER/);

    const e403Review = translateAscHttpError(403, "POST", "/v1/reviewSubmissions", "{}");
    expect(e403Review.options.remediation).toMatch(/App Manager|Admin/);

    const e409Family = translateAscHttpError(
      409,
      "PATCH",
      "/v2/inAppPurchases/123",
      JSON.stringify({
        errors: [
          {
            code: "STATE_ERROR.ENTITY_STATE_INVALID",
            detail: "IS_FAMILY_SHAREABLE cannot be changed while WAITING_FOR_REVIEW",
          },
        ],
      }),
    );
    expect(e409Family.options.remediation).toMatch(/Family Sharing/i);

    const e409Avail = translateAscHttpError(
      409,
      "POST",
      "/v1/inAppPurchasePriceSchedules",
      JSON.stringify({
        errors: [
          {
            code: "ENTITY_ERROR.RELATIONSHIP.INVALID",
            detail: "inAppPurchasePricePoint is INVALID",
          },
        ],
      }),
    );
    expect(e409Avail.options.remediation).toMatch(/availability/i);

    const e409StartDate = translateAscHttpError(
      409,
      "POST",
      "/v1/appPriceSchedules",
      JSON.stringify({
        errors: [{ detail: "Invalid startDate for starting price" }],
      }),
    );
    expect(e409StartDate.options.remediation).toMatch(/Omit startDate/i);
  });
});
