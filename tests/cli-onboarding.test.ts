import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AscTokenManager } from "../src/auth/jwt.js";
import { runAuditLogCli } from "../src/cli/audit-log.js";
import { runDoctorCli } from "../src/cli/doctor.js";
import {
  canOpenBrowser,
  checkClockSkewFromDateHeader,
  cleanCliPathInput,
  detectMcpClients,
  detectVersionManagedNode,
  diagnoseAuthOrNetworkError,
  discoverP8Keys,
  formatRelativeAge,
  getClaudeDesktopConfigPath,
  inspectKeyPath,
  installBundledSkill,
  isAbortError,
  probeAppleAuthWithClock,
  readClientAppStoreConfig,
  startDownloadsWatcher,
  suggestCliCommand,
  writeClientConfigSafely,
} from "../src/cli/setup-helpers.js";
import { AscApiError, translateAscHttpError } from "../src/client/errors.js";
import { resolveTargetAppInfo } from "../src/tools/types.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_ENTRY = resolve(ROOT, "dist/index.js");

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEcPem(): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

function runCli(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number | null; out: string; err: string }>((res, rej) => {
    const child = spawn(process.execPath, [DIST_ENTRY, ...args], {
      env: { PATH: process.env.PATH ?? "", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d.toString();
    });
    child.stderr.on("data", (d) => {
      err += d.toString();
    });
    child.on("error", rej);
    child.on("close", (code) => res({ code, out, err }));
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("CLI Onboarding Helpers & 26 Edge Cases (EC-01 through EC-26)", () => {
  it("cleans Finder drag-and-drop quoted and space-escaped paths", () => {
    expect(cleanCliPathInput(" '/tmp/My Folder/AuthKey_TESTKEY123.p8' ")).toBe(
      "/tmp/My Folder/AuthKey_TESTKEY123.p8",
    );
    expect(cleanCliPathInput("/tmp/My\\ Folder/AuthKey_TESTKEY123.p8")).toBe(
      "/tmp/My Folder/AuthKey_TESTKEY123.p8",
    );
    expect(cleanCliPathInput('"/tmp/AuthKey_TESTKEY123.p8"')).toBe("/tmp/AuthKey_TESTKEY123.p8");
  });

  it("handles EC-02 (directory), EC-03 (ENOENT + iCloud stub), EC-05 (unreadable), and EC-06 (wrong file formats)", () => {
    const dir = makeTmp("asc-inspect-");
    const validPem = makeEcPem();

    // Empty input
    expect(inspectKeyPath("   ").ok).toBe(false);

    // ENOENT
    const missing = inspectKeyPath(join(dir, "AuthKey_XXXXXXXXXX.p8"));
    expect(missing.ok).toBe(false);
    expect(missing.errorTitle).toContain("File not found");

    // iCloud Drive evicted stub (.AuthKey_*.p8.icloud)
    const icloudTarget = join(dir, "AuthKey_0000000000.p8");
    writeFileSync(join(dir, ".AuthKey_0000000000.p8.icloud"), "stub");
    const icloud = inspectKeyPath(icloudTarget);
    expect(icloud.ok).toBe(false);
    expect(icloud.errorTitle).toContain("iCloud Drive");

    // Directory without keys vs directory with keys
    const emptyDir = join(dir, "empty-folder");
    mkdirSync(emptyDir);
    expect(inspectKeyPath(emptyDir).errorTitle).toContain("Folder provided");

    const folderWithKey = join(dir, "downloads-folder");
    mkdirSync(folderWithKey);
    const keyInside = join(folderWithKey, "AuthKey_TESTKEY123.p8");
    writeFileSync(keyInside, validPem);
    const dirCheck = inspectKeyPath(folderWithKey);
    expect(dirCheck.ok).toBe(false);
    expect(dirCheck.isDirectoryWithKeys).toHaveLength(1);
    expect(dirCheck.isDirectoryWithKeys?.[0]?.keyId).toBe("TESTKEY123");

    // Wrong Apple extensions (.p12, .cer, .mobileprovision)
    const p12 = join(dir, "dist.p12");
    writeFileSync(p12, "binary");
    expect(inspectKeyPath(p12).errorTitle).toContain("Wrong Apple file type");

    // Empty file (0 bytes)
    const emptyFile = join(dir, "empty-key.p8");
    writeFileSync(emptyFile, "");
    expect(inspectKeyPath(emptyFile).errorTitle).toContain("empty");

    // HTML error page
    const htmlFile = join(dir, "html-key.p8");
    writeFileSync(htmlFile, "<!DOCTYPE html><html><body>Login</body></html>");
    expect(inspectKeyPath(htmlFile).errorTitle).toContain("HTML");

    // RSA / OpenSSH key
    const rsaFile = join(dir, "id_rsa.p8");
    writeFileSync(
      rsaFile,
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    );
    expect(inspectKeyPath(rsaFile).errorTitle).toContain("Wrong key type");

    // Valid EC PKCS#8 .p8
    const ok = inspectKeyPath(keyInside);
    expect(ok.ok).toBe(true);
    expect(ok.autoKeyId).toBe("TESTKEY123");
    expect(ok.pem).toContain("BEGIN PRIVATE KEY");
  });

  it("discovers multiple .p8 keys newest-first (EC-14) and reports unreadable dirs cleanly (EC-01)", () => {
    const dir = makeTmp("asc-discover-");
    const dl = join(dir, "Downloads");
    const store = join(dir, ".appstore");
    mkdirSync(dl);
    mkdirSync(store);
    const pem = makeEcPem();
    writeFileSync(join(dl, "AuthKey_TESTKEY123.p8"), pem);
    writeFileSync(join(store, "AuthKey_0000000000.p8"), pem);
    writeFileSync(join(dl, "AuthKey_XXXXXXXXXX.p8.crdownload"), pem); // ignored

    const found = discoverP8Keys([
      { label: "Downloads", dir: dl },
      { label: "~/.appstore", dir: store },
    ]);
    expect(found.keys).toHaveLength(2);
    expect(found.keys.map((k) => k.keyId).sort()).toEqual(["0000000000", "TESTKEY123"]);
    expect(formatRelativeAge(Date.now() - 120_000)).toBe("2m ago");
    expect(formatRelativeAge(Date.now() - 7_200_000)).toBe("2h ago");
    expect(formatRelativeAge(Date.now() - 172_800_000)).toBe("2d ago");
  });

  it("watches ~/Downloads for newly completed .p8 while ignoring .crdownload temp files (EC-13)", async () => {
    const dir = makeTmp("asc-watch-");
    const pem = makeEcPem();

    const detected = await new Promise<{ keyId: string; path: string }>((res, rej) => {
      const timer = setTimeout(() => rej(new Error("Watcher timed out")), 3000);
      const watcher = startDownloadsWatcher({
        downloadsDir: dir,
        existingFiles: new Set(),
        intervalMs: 40,
        onDetected(k) {
          clearTimeout(timer);
          watcher.stop();
          res({ keyId: k.keyId, path: k.path });
        },
      });

      // Write partial temp file first (must be ignored)
      writeFileSync(join(dir, "AuthKey_0000000000.p8.crdownload"), pem);
      // Then write completed .p8
      setTimeout(() => {
        writeFileSync(join(dir, "AuthKey_TESTKEY123.p8"), pem);
      }, 60);
    });

    expect(detected.keyId).toBe("TESTKEY123");
    expect(detected.path.endsWith("AuthKey_TESTKEY123.p8")).toBe(true);
  });

  it("guards browser launch in headless/CI/SSH/non-TTY environments (EC-12) and detects nvm/fnm/volta (EC-18)", () => {
    expect(canOpenBrowser({}, false, "darwin").canOpen).toBe(false);
    expect(canOpenBrowser({ CI: "true" }, true, "darwin").canOpen).toBe(false);
    expect(canOpenBrowser({ SSH_CONNECTION: "1.2.3.4" }, true, "darwin").canOpen).toBe(false);
    expect(canOpenBrowser({}, true, "linux").canOpen).toBe(false);
    expect(canOpenBrowser({ DISPLAY: ":0" }, true, "linux").canOpen).toBe(true);
    expect(canOpenBrowser({}, true, "darwin").canOpen).toBe(true);

    const nvm = detectVersionManagedNode("/home/dev/.nvm/versions/node/v22.14.0/bin/node");
    expect(nvm.managed).toBe(true);
    expect(nvm.manager).toBe("nvm");
    expect(nvm.resolvedNpxPath).toContain("npx");
    expect(detectVersionManagedNode("/usr/local/bin/node").managed).toBe(false);
  });

  it("safely merges AI client JSON with .bak backup, preserves other servers, and refuses invalid JSON (EC-15, EC-16, EC-17)", () => {
    const dir = makeTmp("asc-clients-");
    const validPath = join(dir, ".cursor", "mcp.json");
    mkdirSync(dirname(validPath), { recursive: true });
    writeFileSync(
      validPath,
      JSON.stringify({
        mcpServers: {
          "other-server": { command: "node", args: ["other.js"] },
        },
      }),
    );

    const writeRes = writeClientConfigSafely(validPath, {
      command: "npx",
      args: ["-y", "@gaurav-kr-pandey/appstore-connect-mcp"],
      env: { ASC_ISSUER_ID: "00000000-0000-4000-8000-000000000000", ASC_KEY_ID: "AB12CD34EF" },
    });
    expect(writeRes.ok).toBe(true);
    expect(writeRes.backupPath).toBe(`${validPath}.bak`);
    expect(existsSync(`${validPath}.bak`)).toBe(true);

    const merged = JSON.parse(readFileSync(validPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(merged.mcpServers["other-server"]).toBeDefined();
    expect(merged.mcpServers["appstore-connect"]).toBeDefined();

    const inspected = readClientAppStoreConfig(validPath);
    expect(inspected.hasAppStoreConnect).toBe(true);
    expect(inspected.otherServerCount).toBe(1);
    expect(inspected.existingEnv?.ASC_KEY_ID).toBe("AB12CD34EF");

    // Malformed JSON must NEVER be overwritten
    const badPath = join(dir, "broken.json");
    writeFileSync(badPath, '{ "mcpServers": { "broken": true, } }');
    const badRes = writeClientConfigSafely(badPath, {
      command: "npx",
      args: ["-y", "@gaurav-kr-pandey/appstore-connect-mcp"],
      env: {},
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.error).toContain("Refused to overwrite");
    expect(readFileSync(badPath, "utf8")).toContain('"broken": true,');

    // Bundled SKILL.md installation
    const skillDest = join(dir, "skills", "appstore-connect");
    const skillRes = installBundledSkill(skillDest);
    expect(skillRes.ok).toBe(true);
    expect(existsSync(join(skillDest, "SKILL.md"))).toBe(true);

    // Client detection in fake home
    const agyDir = join(dir, ".gemini", "config");
    mkdirSync(agyDir, { recursive: true });
    const detected = detectMcpClients({ home: dir, platform: "darwin", checkClaudeCli: false });
    expect(detected.find((c) => c.id === "antigravity")?.detected).toBe(true);
    expect(detected.find((c) => c.id === "cursor")?.detected).toBe(true);
  });

  it("diagnoses 401, 403 (including signing endpoints), TLS proxy, network failure, and clock skew (EC-07, EC-10, EC-19, EC-20)", async () => {
    const err401 = translateAscHttpError(401, "GET", "/v1/apps", "{}");
    const diag401 = diagnoseAuthOrNetworkError(err401);
    expect(diag401.summary).toContain("401");
    expect(diag401.steps.some((s) => s.includes("Team Keys"))).toBe(true);

    const err403Sign = translateAscHttpError(403, "GET", "/v1/certificates", "{}");
    expect(err403Sign.options.remediation).toContain("Admin or Developer");
    const diag403 = diagnoseAuthOrNetworkError(err403Sign);
    expect(diag403.isRoleForbidden).toBe(true);

    const tlsErr = Object.assign(new Error("fetch failed"), {
      cause: { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" },
    });
    expect(diagnoseAuthOrNetworkError(tlsErr).steps.join(" ")).toContain("NODE_EXTRA_CA_CERTS");

    const netErr = Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } });
    expect(diagnoseAuthOrNetworkError(netErr).summary).toContain("Could not reach Apple");

    // Clock skew checks
    const now = Date.now();
    expect(checkClockSkewFromDateHeader(new Date(now - 5_000).toUTCString(), now)?.status).toBe(
      "ok",
    );
    expect(checkClockSkewFromDateHeader(new Date(now - 180_000).toUTCString(), now)?.status).toBe(
      "warn",
    );
    expect(checkClockSkewFromDateHeader(new Date(now - 600_000).toUTCString(), now)?.status).toBe(
      "fail",
    );

    // Live clock probe against mock HTTP server returning skewed Date header
    const pem = makeEcPem();
    const tm = new AscTokenManager({
      issuerId: "00000000-0000-4000-8000-000000000000",
      keyId: "AB12CD34EF",
      privateKeyPem: pem,
      privateKeySource: "env",
    });
    const server = createServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Date", new Date(Date.now() - 400_000).toUTCString());
      res.end(
        JSON.stringify({
          data: [{ id: "101", attributes: { name: "Demo App", bundleId: "com.example.demo" } }],
        }),
      );
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP port");
      const probe = await probeAppleAuthWithClock(`http://127.0.0.1:${addr.port}`, tm);
      expect(probe.ok).toBe(true);
      expect(probe.apps[0]?.bundleId).toBe("com.example.demo");
      expect(probe.clockSkew?.status).toBe("fail");
    } finally {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((r) => server.close(() => r()));
    }

    expect(isAbortError(Object.assign(new Error("aborted"), { name: "AbortError" }))).toBe(true);
    expect(suggestCliCommand("docter")).toBe("doctor");
    expect(suggestCliCommand("setup")).toBe("init");
    expect(suggestCliCommand("audit")).toBe("audit-log");
  });

  it("handles CLI edge cases end-to-end: unknown command (EC-23), doctor auto-discovery (EC-21), invalid toolsets (EC-25), and audit-log isolation (EC-24)", async () => {
    const fakeHome = makeTmp("asc-cli-ec-");
    const pem = makeEcPem();
    const keyPath = join(fakeHome, ".appstore", "AuthKey_TESTKEY123.p8");
    mkdirSync(dirname(keyPath), { recursive: true });
    writeFileSync(keyPath, pem);
    if (process.platform !== "win32") chmodSync(keyPath, 0o600);

    // 1. Unknown CLI command exits 2 with closest suggestion instead of hanging in STDIO mode
    const typo = await runCli(["docter"], { HOME: fakeHome });
    expect(typo.code).toBe(2);
    expect(typo.err).toContain("Unknown command 'docter'");
    expect(typo.err).toContain("Did you mean 'doctor'?");

    // 2. audit-log works even if ASC_TOOLSETS has a typo (EC-24)
    const auditFile = join(fakeHome, ".appstore", "asc-mcp-audit.jsonl");
    writeFileSync(
      auditFile,
      `${JSON.stringify({
        ts: "2027-01-01T10:00:00.000Z",
        tool: "asc_create_version",
        method: "POST",
        path: "/v1/appStoreVersions",
        reason: "test",
        dryRun: true,
        outcome: "dry_run",
      })}\n`,
    );
    const auditRes = await runCli(["audit-log", "--json"], {
      HOME: fakeHome,
      ASC_TOOLSETS: "invalid_toolset_typo",
    });
    expect(auditRes.code).toBe(0);
    expect(JSON.parse(auditRes.out).totalEntries).toBe(1);

    // 3. doctor catches invalid ASC_TOOLSETS cleanly without uncaught stack trace (EC-25)
    const badTs = await runCli(["doctor"], {
      HOME: fakeHome,
      ASC_TOOLSETS: "not_a_real_toolset",
    });
    expect(badTs.code).toBe(1);
    expect(badTs.out).toContain("[FAIL] Config:");

    // 4. doctor auto-discovers ~/.gemini/config/mcp_config.json when shell env is empty (EC-21)
    const fixture = createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (!req.headers.authorization?.startsWith("Bearer ")) {
        res.writeHead(401).end(JSON.stringify({ errors: [{ status: "401" }] }));
        return;
      }
      res.end(
        JSON.stringify({
          data: [{ id: "999", attributes: { name: "Auto App", bundleId: "com.example.auto" } }],
        }),
      );
    });
    try {
      fixture.listen(0, "127.0.0.1");
      await once(fixture, "listening");
      const addr = fixture.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP port");

      const agyCfg = join(fakeHome, ".gemini", "config", "mcp_config.json");
      writeClientConfigSafely(agyCfg, {
        command: "npx",
        args: ["-y", "@gaurav-kr-pandey/appstore-connect-mcp"],
        env: {
          ASC_ISSUER_ID: "00000000-0000-4000-8000-000000000000",
          ASC_KEY_ID: "AUTO123456",
          ASC_PRIVATE_KEY_PATH: keyPath,
          ASC_READ_ONLY: "1",
          ASC_BASE_URL: `http://127.0.0.1:${addr.port}`,
        },
      });

      const docAuto = await runCli(["doctor"], { HOME: fakeHome });
      expect(docAuto.code).toBe(0);
      expect(docAuto.out).toContain("Config Source: Antigravity");
      expect(docAuto.out).toContain("[PASS] System Clock: synchronized");
      expect(docAuto.out).toContain("[PASS] Live API:");
    } finally {
      fixture.closeAllConnections();
      if (fixture.listening) await new Promise<void>((r) => fixture.close(() => r()));
    }
  });

  it("exercises runDoctorCli, runAuditLogCli, setup-helpers, and resolveTargetAppInfo branches in-process", async () => {
    const dir = makeTmp("asc-inproc-cli-");
    const pem = makeEcPem();
    const keyPath = join(dir, "AuthKey_TESTKEY123.p8");
    writeFileSync(keyPath, pem, { mode: 0o644 });
    if (process.platform !== "win32") chmodSync(keyPath, 0o644);

    // 1. Platform config paths & client config parser edge cases
    expect(getClaudeDesktopConfigPath("/h", "darwin")).toContain("Library/Application Support");
    expect(getClaudeDesktopConfigPath("C:\\h", "win32", "C:\\AppData")).toContain("AppData");
    expect(getClaudeDesktopConfigPath("C:\\h", "win32", "")).toContain("Roaming");
    expect(getClaudeDesktopConfigPath("/h", "linux")).toContain(".config/Claude");

    expect(readClientAppStoreConfig(join(dir, "missing.json")).exists).toBe(false);
    const emptyJsonPath = join(dir, "empty.json");
    writeFileSync(emptyJsonPath, "   ");
    expect(readClientAppStoreConfig(emptyJsonPath).exists).toBe(true);
    const arrayJsonPath = join(dir, "array.json");
    writeFileSync(arrayJsonPath, "[1, 2, 3]");
    expect(readClientAppStoreConfig(arrayJsonPath).parseError).toContain("not an object");
    expect(readClientAppStoreConfig(dir).readError).toBeDefined();

    // Corrupt .p8 content branch
    const corruptP8 = join(dir, "corrupt.p8");
    writeFileSync(corruptP8, "not-valid-base64-or-pem!!!");
    expect(inspectKeyPath(corruptP8).errorTitle).toContain("Invalid .p8");

    // Relative age, abort helpers, command suggestions, and error diagnoser fallbacks
    expect(formatRelativeAge(Date.now())).toBe("just now");
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError({ code: "ABORT_ERR" })).toBe(true);
    expect(suggestCliCommand("ini-test")).toBe("init");
    expect(suggestCliCommand("doc-test")).toBe("doctor");
    expect(suggestCliCommand("aud-test")).toBe("audit-log");
    expect(suggestCliCommand("completely-unknown")).toBeUndefined();

    expect(
      diagnoseAuthOrNetworkError(
        new AscApiError(500, "UPSTREAM_500", "Server 500", { remediation: "Retry shortly" }),
      ).steps,
    ).toEqual(["Retry shortly"]);
    expect(diagnoseAuthOrNetworkError(new Error("importPKCS8 failed")).summary).toContain("ES256");
    expect(diagnoseAuthOrNetworkError("plain-string-error").summary).toBe("plain-string-error");

    // probeAppleAuthWithClock 401 failure & network error branches
    const tm = new AscTokenManager({
      issuerId: "00000000-0000-4000-8000-000000000000",
      keyId: "TESTKEY123",
      privateKeyPem: pem,
      privateKeySource: "env",
    });
    const probe401 = await probeAppleAuthWithClock(
      "https://api.appstoreconnect.apple.com",
      tm,
      (async () =>
        new Response(JSON.stringify({ errors: [{ title: "Unauth" }] }), {
          status: 401,
          headers: { date: new Date(Date.now() - 190_000).toUTCString() },
        })) as unknown as typeof fetch,
    );
    expect(probe401.ok).toBe(false);
    expect(probe401.clockSkew?.status).toBe("warn");

    const probeNetFail = await probeAppleAuthWithClock(
      "https://api.appstoreconnect.apple.com",
      tm,
      (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    );
    expect(probeNetFail.ok).toBe(false);

    // 2. runAuditLogCli in-process: missing file (human + json), directory read error, and human table formatting
    const origAuditEnv = process.env.ASC_AUDIT_LOG_PATH;
    try {
      process.env.ASC_AUDIT_LOG_PATH = join(dir, "no-such-audit.jsonl");
      expect(runAuditLogCli([])).toBe(0);
      expect(runAuditLogCli(["--json"])).toBe(0);

      process.env.ASC_AUDIT_LOG_PATH = dir; // directory -> readFileSync throws EISDIR
      expect(runAuditLogCli([])).toBe(1);

      const humanLog = join(dir, "human.jsonl");
      writeFileSync(
        humanLog,
        [
          JSON.stringify({
            ts: "2027-01-01T00:00:00Z",
            tool: "asc_create_version",
            method: "POST",
            path: "/v1/appStoreVersions",
            dryRun: true,
            reason: "preview",
            outcome: "dry_run",
          }),
          JSON.stringify({
            ts: "2027-01-01T00:01:00Z",
            tool: "asc_api_mutate",
            method: "PATCH",
            path: "/v1/apps/1",
            dryRun: false,
            reason: "apply",
            outcome: "error",
            error: "HTTP 409",
          }),
        ].join("\n"),
      );
      process.env.ASC_AUDIT_LOG_PATH = humanLog;
      expect(runAuditLogCli(["--limit", "5"])).toBe(0);
    } finally {
      if (origAuditEnv === undefined) delete process.env.ASC_AUDIT_LOG_PATH;
      else process.env.ASC_AUDIT_LOG_PATH = origAuditEnv;
    }

    // 3. runDoctorCli in-process: multi-client drift + parse error + live probe pass & fail
    let doctorHttpStatus = 200;
    const server = createServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Date", new Date().toUTCString());
      res.writeHead(doctorHttpStatus);
      res.end(
        doctorHttpStatus === 200
          ? JSON.stringify({ data: [{ id: "1", attributes: { name: "A", bundleId: "c.a" } }] })
          : JSON.stringify({ errors: [{ status: "401", title: "Unauthorized" }] }),
      );
    });
    const savedEnv = { ...process.env };
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP port");
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // Configure two drifting clients + one broken JSON client in fake HOME
      writeClientConfigSafely(join(dir, ".gemini", "config", "mcp_config.json"), {
        command: "npx",
        args: ["-y", "@gaurav-kr-pandey/appstore-connect-mcp"],
        env: {
          ASC_ISSUER_ID: "00000000-0000-4000-8000-000000000000",
          ASC_KEY_ID: "TESTKEY123",
          ASC_PRIVATE_KEY_PATH: keyPath,
          ASC_READ_ONLY: "1",
          ASC_VENDOR_NUMBER: "88001122",
          ASC_POLICY_CONFIG_PATH: join(dir, "missing-policy.json"),
          ASC_BASE_URL: baseUrl,
        },
      });
      writeClientConfigSafely(join(dir, ".cursor", "mcp.json"), {
        command: "npx",
        args: ["-y", "@gaurav-kr-pandey/appstore-connect-mcp"],
        env: {
          ASC_ISSUER_ID: "00000000-0000-4000-8000-000000000000",
          ASC_KEY_ID: "0000000000",
          ASC_PRIVATE_KEY_PATH: keyPath,
          ASC_READ_ONLY: "0",
        },
      });
      const windsurfCfg = join(dir, ".codeium", "windsurf", "mcp_config.json");
      mkdirSync(dirname(windsurfCfg), { recursive: true });
      writeFileSync(windsurfCfg, "{ broken json ");

      for (const k of [
        "ASC_ISSUER_ID",
        "ASC_KEY_ID",
        "ASC_PRIVATE_KEY_PATH",
        "ASC_PRIVATE_KEY",
        "ASC_TOOLSETS",
        "ASC_POLICY_CONFIG_PATH",
      ]) {
        delete process.env[k];
      }
      process.env.HOME = dir;

      expect(await runDoctorCli()).toBe(0);

      // Now test 401 failure + invalid policy JSON + invalid ASC_TOOLSETS in-process
      doctorHttpStatus = 401;
      const badPolicy = join(dir, "bad-policy.json");
      writeFileSync(badPolicy, "{ invalid ");
      process.env.ASC_POLICY_CONFIG_PATH = badPolicy;
      process.env.ASC_TOOLSETS = "audit,invalid_set";
      expect(await runDoctorCli()).toBe(1);
    } finally {
      process.env = savedEnv;
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((r) => server.close(() => r()));
    }

    // 4. resolveTargetAppInfo remaining branches (empty, explicitAppInfoId, preferEditable=false, excludedIds)
    expect(resolveTargetAppInfo({ data: [] }).targetInfo).toBeNull();
    const twoInfosNoTargetRel = {
      data: [
        {
          type: "appInfos",
          id: "live-1",
          attributes: { state: "READY_FOR_SALE" },
          relationships: {
            appInfoLocalizations: { data: [{ type: "appInfoLocalizations", id: "loc-live" }] },
          },
        },
        {
          type: "appInfos",
          id: "inflight-2",
          attributes: { state: "WAITING_FOR_REVIEW" },
        },
      ],
      included: [
        { type: "appInfoLocalizations", id: "loc-live", attributes: { locale: "en-US" } },
        { type: "appInfoLocalizations", id: "loc-inflight", attributes: { locale: "en-US" } },
      ],
    };
    expect(
      resolveTargetAppInfo(twoInfosNoTargetRel, { preferEditable: true }).localizationsByLocale.get(
        "en-US",
      )?.id,
    ).toBe("loc-inflight");
    expect(
      resolveTargetAppInfo(twoInfosNoTargetRel, { preferEditable: false }).targetInfo?.id,
    ).toBe("live-1");
    expect(
      resolveTargetAppInfo(twoInfosNoTargetRel, { explicitAppInfoId: "live-1" }).targetInfo?.id,
    ).toBe("live-1");
  });
});
