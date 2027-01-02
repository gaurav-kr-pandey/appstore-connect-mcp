/**
 * Quantitative Reliability, Zero-Flake Soak, Tail-Latency (p95/p99), and 500 MB Streaming Memory Gate.
 *
 * Enforces:
 * - REL-A01: 100.0% STDIO stdout JSON-RPC 2.0 wire purity (0 stray bytes)
 * - REL-B01: 0.00% flake rate across N=50 consecutive protocol + tool iterations (retry = 0)
 * - REL-B05: 100.0% SHA-256 bit-exactness + transient 503 chunk retry recovery on 500 MB upload
 * - REL-B06..B09: p95 / p99 tail-latency SLOs (cold boot, tools/list, 40-locale lint, OpenAPI search, 500 MB MOV inspect)
 * - REL-B10: Bounded streaming memory footprint (<= 240 MB peak RSS / <= 96 MB RSS delta on 500 MB file)
 * - REL-B11: <= 40 default tools and <= 65 KB serialized tools/list schema payload
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_ENTRY = resolve(ROOT, "dist/index.js");

if (!existsSync(DIST_ENTRY)) {
  console.error("dist/index.js not found. Run `npm run build` before `npm run test:reliability`.");
  process.exit(1);
}

const { Client } = await import(
  pathToFileURL(join(ROOT, "node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js")).href
);
const { StdioClientTransport } = await import(
  pathToFileURL(join(ROOT, "node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js")).href
);
const { AscTokenManager } = await import(pathToFileURL(join(ROOT, "dist/auth/jwt.js")).href);
const { AscHttpClient } = await import(pathToFileURL(join(ROOT, "dist/client/http.js")).href);
const { executeUploadOperations } = await import(
  pathToFileURL(join(ROOT, "dist/upload/chunked-uploader.js")).href
);
const { computeFileChecksums, inspectVideoFile } = await import(
  pathToFileURL(join(ROOT, "dist/upload/media-inspector.js")).href
);

function percentile(samples, p) {
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

const COLD_BOOT_RUNS = 20;
const SOAK_ITERATIONS = 50;
const hermeticHome = mkdtempSync(join(tmpdir(), "asc-sre-hermetic-home-"));
process.on("exit", () => {
  try {
    rmSync(hermeticHome, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
});

console.log(
  "Running SRE Reliability, 50x Zero-Flake Soak, Tail-Latency & 500 MB Memory Suite...\n",
);

// ---------------------------------------------------------------------------
// 1. Cold STDIO Boot Tail Latency & 100.0% stdout JSON-RPC Wire Purity (REL-A01, REL-B06)
// ---------------------------------------------------------------------------
const coldBootSamplesMs = [];
let totalStdoutFrames = 0;
let nonJsonRpcFrames = 0;

for (let i = 0; i < COLD_BOOT_RUNS; i++) {
  const t0 = performance.now();
  await new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [DIST_ENTRY], {
      cwd: hermeticHome,
      env: { PATH: process.env.PATH ?? "", HOME: hermeticHome, ASC_DEBUG: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdoutBuf = "";
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        totalStdoutFrames += 1;
        try {
          const parsed = JSON.parse(line);
          if (parsed.jsonrpc !== "2.0") nonJsonRpcFrames += 1;
          if (parsed.id === 1) {
            coldBootSamplesMs.push(performance.now() - t0);
            child.kill("SIGTERM");
          }
        } catch {
          nonJsonRpcFrames += 1;
        }
      }
    });
    child.on("error", rejectRun);
    child.on("close", () => resolveRun());

    const initReq = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "sre-coldboot-probe", version: "1.0.0" },
      },
    });
    child.stdin.write(`${initReq}\n`);
  });
}

assert.equal(coldBootSamplesMs.length, COLD_BOOT_RUNS);
assert.equal(nonJsonRpcFrames, 0, `REL-A01 breach: ${nonJsonRpcFrames} non-JSON-RPC stdout frames`);
const bootP50 = percentile(coldBootSamplesMs, 50);
const bootP95 = percentile(coldBootSamplesMs, 95);
const bootP99 = percentile(coldBootSamplesMs, 99);
assert.ok(bootP95 <= 450, `REL-B06 breach: cold boot p95=${bootP95}ms > 450ms`);
assert.ok(bootP99 <= 650, `REL-B06 breach: cold boot p99=${bootP99}ms > 650ms`);
console.log(
  `  [PASS] REL-A01 & REL-B06 Cold STDIO Boot (${COLD_BOOT_RUNS}/${COLD_BOOT_RUNS} pure frames=${totalStdoutFrames}, non-JSON-RPC=0): p50=${bootP50}ms, p95=${bootP95}ms, p99=${bootP99}ms`,
);

// ---------------------------------------------------------------------------
// 2. N = 50 Consecutive Zero-Flake Soak & Latency Gate (REL-B01, REL-B07, REL-B08, REL-B11)
// ---------------------------------------------------------------------------
const fortyLocales = Array.from({ length: 40 }, (_, idx) => ({
  locale: idx === 0 ? "en-US" : `loc-${idx}`,
  name: "ClipCraft Studio",
  subtitle: "4K Screen & Camera Capture",
  keywords: "recorder,capture,video,studio,workflow",
  promotionalText: "Record crisp 60fps tutorials with automatic cursor zoom.",
  description: "Professional screen recording studio for native creators.",
  whatsNew: "Performance and reliability improvements.",
  marketingUrl: "https://example.com/clipcraft",
  supportUrl: "https://example.com/support",
  privacyPolicyUrl: "https://example.com/privacy",
}));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [DIST_ENTRY],
  cwd: hermeticHome,
  env: { PATH: process.env.PATH ?? "", HOME: hermeticHome },
  stderr: "pipe",
});
const client = new Client({ name: "sre-soak-client", version: "1.0.0" });
await client.connect(transport);

const listLatencies = [];
const lintLatencies = [];
const searchLatencies = [];
let toolsPayloadBytes = 0;
let defaultToolCount = 0;

try {
  for (let iter = 1; iter <= SOAK_ITERATIONS; iter++) {
    const tList0 = performance.now();
    const toolsRes = await client.listTools();
    listLatencies.push(performance.now() - tList0);

    if (iter === 1) {
      defaultToolCount = toolsRes.tools.length;
      toolsPayloadBytes = Buffer.byteLength(JSON.stringify(toolsRes), "utf8");
      assert.ok(defaultToolCount <= 40, `REL-B11 breach: default tools ${defaultToolCount} > 40`);
      assert.ok(
        toolsPayloadBytes <= 65 * 1024,
        `REL-B11 breach: tools/list payload ${toolsPayloadBytes}B > 66560B`,
      );
    } else {
      assert.equal(toolsRes.tools.length, defaultToolCount);
    }

    const resList = await client.listResources();
    assert.equal(resList.resources.length, 2);
    const specRead = await client.readResource({ uri: "asc://spec/info" });
    assert.equal(JSON.parse(specRead.contents[0].text).operationCount, 1342);

    const promptList = await client.listPrompts();
    assert.equal(promptList.prompts.length, 5);
    const promptMsg = await client.getPrompt({
      name: "pre-release-audit",
      arguments: { appId: "1234567890" },
    });
    assert.equal(promptMsg.messages[0].role, "user");

    const tLint0 = performance.now();
    const lintRes = await client.callTool({
      name: "asc_lint_metadata",
      arguments: { locales: fortyLocales },
    });
    lintLatencies.push(performance.now() - tLint0);
    assert.ok(!lintRes.isError && lintRes.structuredContent.passed === true);

    const tSearch0 = performance.now();
    const searchRes = await client.callTool({
      name: "asc_api_search",
      arguments: { query: "subscriptionGroups", method: "GET" },
    });
    searchLatencies.push(performance.now() - tSearch0);
    assert.ok(!searchRes.isError && searchRes.structuredContent.count > 0);
  }
} finally {
  await client.close().catch(() => {});
}

const listP95 = percentile(listLatencies, 95);
const listP99 = percentile(listLatencies, 99);
const lintP95 = percentile(lintLatencies, 95);
const lintP99 = percentile(lintLatencies, 99);
const searchP95 = percentile(searchLatencies, 95);
const searchP99 = percentile(searchLatencies, 99);

assert.ok(
  listP95 <= 50 && listP99 <= 100,
  `REL-B07 breach: listTools p95=${listP95}ms p99=${listP99}ms`,
);
assert.ok(
  lintP95 <= 60 && lintP99 <= 120,
  `REL-B08 breach: 40-locale lint p95=${lintP95}ms p99=${lintP99}ms`,
);
assert.ok(
  searchP95 <= 45 && searchP99 <= 90,
  `REL-B08 breach: OpenAPI search p95=${searchP95}ms p99=${searchP99}ms`,
);

console.log(
  `  [PASS] REL-B01 Zero-Flake Soak: ${SOAK_ITERATIONS}/${SOAK_ITERATIONS} consecutive iterations passed (0.00% flake rate)`,
);
console.log(
  `  [PASS] REL-B07 & REL-B11 Discovery Budget: ${defaultToolCount} default tools (${(toolsPayloadBytes / 1024).toFixed(1)} KB <= 65 KB), p95=${listP95}ms, p99=${listP99}ms`,
);
console.log(
  `  [PASS] REL-B08 40-Locale Linter & 1,342-Op Search Latency: lint p95=${lintP95}ms/p99=${lintP99}ms · search p95=${searchP95}ms/p99=${searchP99}ms`,
);

// ---------------------------------------------------------------------------
// 3. 500 MB Non-Faststart .mov Inspection, Streaming Hash, Fault-Injected Chunk Upload & RSS Gate
// ---------------------------------------------------------------------------
const tmp = mkdtempSync(join(tmpdir(), "asc-sre-500mb-"));
const bigMovPath = join(tmp, "recording-500mb.mov");
const TOTAL_BYTES = 500 * 1024 * 1024; // 524,288,000 bytes (500 MiB)
const CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB chunks

try {
  // Construct a valid 500 MiB non-faststart QuickTime .mov where 64-bit mdat comes BEFORE trailing moov/mvhd!
  const ftyp = Buffer.alloc(20);
  ftyp.writeUInt32BE(20, 0);
  ftyp.write("ftypqt  ", 4, "ascii");

  const mvhdV1 = Buffer.alloc(44);
  mvhdV1.writeUInt32BE(44, 0);
  mvhdV1.write("mvhd", 4, "ascii");
  mvhdV1[8] = 1;
  mvhdV1.writeUInt32BE(600, 28);
  mvhdV1.writeBigUInt64BE(BigInt(22 * 600), 32); // 22.00s
  const moov = Buffer.alloc(8 + mvhdV1.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write("moov", 4, "ascii");
  mvhdV1.copy(moov, 8);

  const mdatOffset = ftyp.length;
  const mdatSize = TOTAL_BYTES - ftyp.length - moov.length;
  const mdatHdr = Buffer.alloc(16);
  mdatHdr.writeUInt32BE(1, 0); // 64-bit extended ISO BMFF box size
  mdatHdr.write("mdat", 4, "ascii");
  mdatHdr.writeBigUInt64BE(BigInt(mdatSize), 8);

  const fd = openSync(bigMovPath, "w");
  try {
    ftruncateSync(fd, TOTAL_BYTES);
    writeSync(fd, ftyp, 0, ftyp.length, 0);
    writeSync(fd, mdatHdr, 0, mdatHdr.length, mdatOffset);
    writeSync(fd, moov, 0, moov.length, mdatOffset + mdatSize);
  } finally {
    closeSync(fd);
  }

  // REL-B09: Inspect 500 MiB non-faststart .mov with moov at the very end!
  const tInspect0 = performance.now();
  const videoInfo = inspectVideoFile(bigMovPath);
  const inspectMs = Number((performance.now() - tInspect0).toFixed(2));
  assert.equal(videoInfo.fileSize, TOTAL_BYTES);
  assert.equal(videoInfo.durationSeconds, 22);
  assert.ok(inspectMs <= 120, `REL-B09 breach: 500 MB MOV inspect took ${inspectMs}ms > 120ms`);
  console.log(
    `  [PASS] REL-B09 500 MiB Non-Faststart .mov Tail-Moov Inspection: ${videoInfo.durationSeconds}s parsed in ${inspectMs}ms (<= 120ms)`,
  );

  // REL-B05 & REL-B10: Stream 500 MiB checksums + 63 x 8 MiB chunked upload with transient 503 fault on chunk #17
  const baselineRss = process.memoryUsage().rss;
  let peakRss = baselineRss;
  const sampleRss = () => {
    const cur = process.memoryUsage().rss;
    if (cur > peakRss) peakRss = cur;
  };

  const diskSums = await computeFileChecksums(bigMovPath);
  sampleRss();
  assert.equal(diskSums.fileSize, TOTAL_BYTES);

  const uploadOps = [];
  for (let offset = 0, part = 0; offset < TOTAL_BYTES; offset += CHUNK_BYTES, part++) {
    const length = Math.min(CHUNK_BYTES, TOTAL_BYTES - offset);
    uploadOps.push({
      method: "PUT",
      url: `https://uploads.apple.example/500mb/part-${part}`,
      offset,
      length,
    });
  }

  const receiverSha256 = createHash("sha256");
  let injected503 = false;
  let chunkRetryCount = 0;

  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const tm = new AscTokenManager({
    issuerId: "00000000-0000-4000-8000-000000000099",
    keyId: "SRESOAKKEY",
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    privateKeySource: "env",
  });
  const uploadClient = new AscHttpClient(tm, {
    baseUrl: "https://api.appstoreconnect.apple.com",
    readOnly: false,
    maxChunkPutRetries: 3,
    sleepImpl: async () => {
      chunkRetryCount += 1;
    },
    fetchImpl: async (input, init) => {
      sampleRss();
      const u = String(input);
      if (u.endsWith("/part-17") && !injected503) {
        injected503 = true;
        return new Response("Service Unavailable", { status: 503 });
      }
      receiverSha256.update(init.body);
      return new Response(null, { status: 200 });
    },
  });

  const upStats = await executeUploadOperations({
    client: uploadClient,
    filePath: bigMovPath,
    uploadOperations: uploadOps,
  });
  sampleRss();

  const receivedHash = receiverSha256.digest("hex");
  const peakRssMb = Number((peakRss / (1024 * 1024)).toFixed(1));
  const deltaRssMb = Number(((peakRss - baselineRss) / (1024 * 1024)).toFixed(1));

  assert.equal(upStats.totalBytes, TOTAL_BYTES);
  assert.equal(chunkRetryCount, 1, "Expected exactly 1 transient 503 chunk retry");
  assert.equal(receivedHash, diskSums.sha256, "REL-B05 breach: 500 MiB SHA-256 mismatch!");
  assert.ok(
    deltaRssMb <= 80 && peakRssMb <= 180,
    `REL-B10 breach: peakRSS=${peakRssMb}MB (delta=${deltaRssMb}MB) while streaming 500 MiB file`,
  );

  console.log(
    `  [PASS] REL-B05 & REL-B10 500 MiB Streaming Upload & Fault Recovery: ${upStats.chunksUploaded} chunks, 1 injected 503 recovered, 100.0% SHA-256 match, peakRSS=${peakRssMb} MB (delta=+${deltaRssMb} MB)`,
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log("\nAll SRE Reliability, Zero-Flake Soak, Latency & Memory Gates PASSED!");
