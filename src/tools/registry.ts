// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ProgressReporter, RegisteredToolSpec, ToolContext } from "./types.js";
import { errorResult } from "./types.js";

/**
 * Deterministic MCP tool registry with defense-in-depth read-only filtering
 * and static annotation invariant enforcement (NFR-02.1, NFR-02.2).
 */
export class ToolRegistry {
  private readonly registered: RegisteredToolSpec[] = [];

  registerAll(server: McpServer, specs: RegisteredToolSpec[], ctx: ToolContext): void {
    for (const spec of specs) {
      // Static invariant: readOnlyHint MUST be the exact inverse of isWrite
      if (spec.isWrite === spec.annotations.readOnlyHint) {
        throw new Error(
          `Tool annotation invariant violation on '${spec.name}': isWrite (${spec.isWrite}) conflicts with readOnlyHint (${spec.annotations.readOnlyHint}).`,
        );
      }
      if (!spec.isWrite && spec.annotations.destructiveHint) {
        throw new Error(
          `Tool annotation invariant violation on '${spec.name}': read-only tool cannot set destructiveHint=true.`,
        );
      }

      // Toolset filter
      if (!ctx.config.toolsets.has(spec.toolset)) {
        continue;
      }

      // Defense-in-depth ASC_READ_ONLY registration filter
      if (ctx.config.readOnly && spec.isWrite) {
        continue;
      }

      this.registered.push(spec);

      server.registerTool(
        spec.name,
        {
          title: spec.annotations.title,
          description: spec.description,
          inputSchema: spec.inputSchema,
          annotations: spec.annotations,
        },
        async (args, extra) => {
          const progressToken = extra._meta?.progressToken;
          const progress: ProgressReporter = {
            async report(current: number, total?: number, message?: string) {
              if (progressToken === undefined) return;
              try {
                await extra.sendNotification({
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress: current,
                    ...(total !== undefined ? { total } : {}),
                    ...(message ? { message } : {}),
                  },
                });
              } catch {
                // Best-effort progress notification
              }
            },
          };

          try {
            return await spec.handler(args as Record<string, unknown>, ctx, progress);
          } catch (err) {
            return errorResult(err);
          }
        },
      );
    }
  }

  getRegisteredSpecs(): readonly RegisteredToolSpec[] {
    return this.registered;
  }
}
