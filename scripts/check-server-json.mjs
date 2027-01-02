/**
 * Verifies Official MCP Registry server.json stays strictly aligned with package.json.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
const srv = JSON.parse(readFileSync(resolve(ROOT, "server.json"), "utf8"));
const serverTs = readFileSync(resolve(ROOT, "src/server.ts"), "utf8");

const errors = [];

const hardcodedVerMatch = serverTs.match(/SERVER_VERSION\s*=\s*["']([^"']+)["']/);
if (hardcodedVerMatch && hardcodedVerMatch[1] !== pkg.version) {
  errors.push(
    `src/server.ts hardcoded SERVER_VERSION (${hardcodedVerMatch[1]}) !== package.json version (${pkg.version})`,
  );
}

const staleFallbackMatch = serverTs.match(/return\s+["'](\d+\.\d+\.\d+)["'];/);
if (
  staleFallbackMatch &&
  staleFallbackMatch[1] !== "0.0.0" &&
  staleFallbackMatch[1] !== pkg.version
) {
  errors.push(
    `src/server.ts loadPackageVersion fallback (${staleFallbackMatch[1]}) is stale vs package.json (${pkg.version})`,
  );
}

if (!srv.$schema?.includes("static.modelcontextprotocol.io/schemas/")) {
  errors.push("server.json missing official static.modelcontextprotocol.io $schema URL");
}
if (srv.name !== pkg.mcpName) {
  errors.push(`server.json name (${srv.name}) !== package.json mcpName (${pkg.mcpName})`);
}
if (srv.version !== pkg.version) {
  errors.push(`server.json version (${srv.version}) !== package.json version (${pkg.version})`);
}
if (typeof srv.description !== "string" || srv.description.length > 100) {
  errors.push(
    `server.json description must be <= 100 characters for Official MCP Registry (got ${srv.description?.length ?? 0})`,
  );
}
const npmPkg = Array.isArray(srv.packages)
  ? srv.packages.find((p) => p.registryType === "npm")
  : null;
if (!npmPkg) {
  errors.push("server.json missing npm package entry in packages[]");
} else {
  if (npmPkg.identifier !== pkg.name) {
    errors.push(
      `server.json npm identifier (${npmPkg.identifier}) !== package.json name (${pkg.name})`,
    );
  }
  if (npmPkg.version !== pkg.version) {
    errors.push(
      `server.json npm version (${npmPkg.version}) !== package.json version (${pkg.version})`,
    );
  }
  if (npmPkg.transport?.type !== "stdio") {
    errors.push(`server.json npm transport.type must be 'stdio', got '${npmPkg.transport?.type}'`);
  }
}
if (!pkg.bin || Object.keys(pkg.bin).length === 0) {
  errors.push("package.json missing bin entry required for npx stdio execution");
}

if (errors.length > 0) {
  console.error("server.json validation FAILED:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(`server.json validated cleanly (${srv.name}@${srv.version}).`);
