#!/usr/bin/env node
// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { runAuditLogCli } from "./cli/audit-log.js";
import { runDoctorCli } from "./cli/doctor.js";
import { runInitCli } from "./cli/init.js";
import { createAppStoreConnectServer, SERVER_NAME, SERVER_VERSION } from "./server.js";

async function main(): Promise<void> {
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
        "  appstore-connect-mcp init        Interactive .p8 key setup & live auth verification\n" +
        "  appstore-connect-mcp doctor      Read-only diagnostic of credentials, key perms, and API health\n" +
        "  appstore-connect-mcp audit-log   Inspect recent local JSONL write audit log entries (--limit N, --json)\n" +
        "  appstore-connect-mcp --version\n",
    );
    return;
  }

  if (arg === "init") {
    process.exitCode = await runInitCli();
    return;
  }

  if (arg === "doctor") {
    process.exitCode = await runDoctorCli();
    return;
  }

  if (arg === "audit-log") {
    process.exitCode = runAuditLogCli();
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
