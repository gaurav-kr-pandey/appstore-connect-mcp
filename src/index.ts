#!/usr/bin/env node
// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { runAuditLogCli } from "./cli/audit-log.js";
import { runDoctorCli } from "./cli/doctor.js";
import { runInitCli } from "./cli/init.js";
import { suggestCliCommand } from "./cli/setup-helpers.js";
import { createAppStoreConnectServer, SERVER_NAME, SERVER_VERSION } from "./server.js";

function checkNodeVersion(): boolean {
  const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  if (!Number.isFinite(major) || major < 20) {
    console.error(
      `[${SERVER_NAME}] Node.js >= 20.0.0 is required (detected v${process.versions.node}). Please upgrade Node.js (https://nodejs.org).`,
    );
    return false;
  }
  return true;
}

async function main(): Promise<void> {
  if (!checkNodeVersion()) {
    process.exitCode = 1;
    return;
  }

  const arg = process.argv[2];

  if (arg === "--version" || arg === "-v") {
    process.stdout.write(`${SERVER_NAME} ${SERVER_VERSION}\n`);
    return;
  }

  if (arg === "--help" || arg === "-h") {
    process.stdout.write(
      `${SERVER_NAME} v${SERVER_VERSION} — Policy-Hardened App Store Connect MCP Server\n\n` +
        "Usage:\n" +
        "  appstore-connect-mcp             Start MCP server over stdio\n" +
        "  appstore-connect-mcp init        Guided setup: opens Apple Keys page, auto-picks .p8, tests auth, configures AI clients\n" +
        "                                   Flags: --no-browser, --no-auto-configure\n" +
        "  appstore-connect-mcp doctor      Health check (auto-discovers shell env or local AI client MCP configs)\n" +
        "  appstore-connect-mcp audit-log   Inspect recent local JSONL write audit log entries (--limit N, --json)\n" +
        "  appstore-connect-mcp --version\n",
    );
    return;
  }

  if (arg === "init" || arg === "setup") {
    process.exitCode = await runInitCli(process.argv.slice(3));
    return;
  }

  if (arg === "doctor") {
    process.exitCode = await runDoctorCli();
    return;
  }

  if (arg === "audit-log") {
    process.exitCode = runAuditLogCli(process.argv.slice(3));
    return;
  }

  if (arg) {
    const hint = suggestCliCommand(arg);
    console.error(
      `[${SERVER_NAME}] Unknown command '${arg}'.${hint ? ` Did you mean '${hint}'?` : ""}\nRun 'appstore-connect-mcp --help' for valid commands.`,
    );
    process.exitCode = 2;
    return;
  }

  const { server } = createAppStoreConnectServer();
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await server.close();
    } catch {
      // Ignore close errors during exit
    }
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  await server.connect(transport);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[${SERVER_NAME}] Fatal startup error: ${msg}`);
  process.exit(1);
});
