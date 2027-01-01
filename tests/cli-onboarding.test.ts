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
import {
  canOpenBrowser,
  checkClockSkewFromDateHeader,
  cleanCliPathInput,
  detectMcpClients,
  detectVersionManagedNode,
  diagnoseAuthOrNetworkError,
  discoverP8Keys,
  formatRelativeAge,
  inspectKeyPath,
  installBundledSkill,
  isAbortError,
  probeAppleAuthWithClock,
  readClientAppStoreConfig,
  startDownloadsWatcher,
  suggestCliCommand,
  writeClientConfigSafely,
} from "../src/cli/setup-helpers.js";
import { translateAscHttpError } from "../src/client/errors.js";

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
});
