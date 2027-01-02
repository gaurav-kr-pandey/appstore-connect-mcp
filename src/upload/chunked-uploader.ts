// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { open } from "node:fs/promises";
import type { AscHttpClient, JsonApiDocument, JsonApiResource } from "../client/http.js";
import type { ProgressReporter } from "../tools/types.js";

export interface AppleUploadOperation {
  method?: string;
  url: string;
  length: number;
  offset: number;
  requestHeaders?: Array<{ name: string; value: string }>;
}

const MAX_SINGLE_CHUNK_BYTES = 64 * 1024 * 1024; // 64 MiB safety ceiling per presigned PUT part

/**
 * Streams exact byte slices from a local file and uploads each chunk to Apple's presigned URLs
 * without attaching Apple JWT credentials and without buffering huge .pkg/.ipa files in memory.
 */
export async function executeUploadOperations(args: {
  client: AscHttpClient;
  filePath: string;
  uploadOperations: AppleUploadOperation[];
  progress?: ProgressReporter;
  label?: string;
  openImpl?: typeof open;
}): Promise<{ chunksUploaded: number; totalBytes: number }> {
  const { client, filePath, uploadOperations, progress } = args;
  if (!Array.isArray(uploadOperations) || uploadOperations.length === 0) {
    throw new Error("Apple returned zero uploadOperations for reserved asset.");
  }

  for (const op of uploadOperations) {
    if (!op) continue;
    if (
      !Number.isInteger(op.length) ||
      op.length < 0 ||
      !Number.isInteger(op.offset) ||
      op.offset < 0
    ) {
      throw new Error(
        `Invalid Apple uploadOperation range (offset=${String(op.offset)}, length=${String(op.length)}).`,
      );
    }
    if (op.length > MAX_SINGLE_CHUNK_BYTES) {
      throw new Error(
        `Apple uploadOperation chunk length (${op.length} bytes) exceeds 64 MiB safety ceiling.`,
      );
    }
  }

  const label = args.label ?? "asset";
  const openFn = args.openImpl ?? open;
  const maxChunkBytes = uploadOperations.reduce((max, op) => Math.max(max, op?.length ?? 0), 0);
  // Reuse a single scratch buffer across sequential chunk reads to avoid O(fileSize) GC churn on multi-GB archives.
  const scratchBuf = Buffer.allocUnsafe(Math.max(1, maxChunkBytes));
  const handle = await openFn(filePath, "r");
  let totalBytes = 0;

  try {
    for (let i = 0; i < uploadOperations.length; i++) {
      const op = uploadOperations[i];
      if (!op) continue;
      if (op.method && op.method.toUpperCase() !== "PUT") {
        throw new Error(
          `Unsupported Apple uploadOperation HTTP method '${op.method}' (expected PUT).`,
        );
      }
      const chunkBuf = scratchBuf.subarray(0, op.length);
      let bytesReadTotal = 0;
      while (bytesReadTotal < op.length) {
        const { bytesRead } = await handle.read(
          chunkBuf,
          bytesReadTotal,
          op.length - bytesReadTotal,
          op.offset + bytesReadTotal,
        );
        if (bytesRead <= 0) break;
        bytesReadTotal += bytesRead;
      }
      if (bytesReadTotal !== op.length) {
        throw new Error(
          `Unexpected EOF at offset ${op.offset} while reading ${op.length} bytes from '${filePath}' (got ${bytesReadTotal} bytes).`,
        );
      }
      const slice = chunkBuf;

      const headers: Record<string, string> = {};
      for (const h of op.requestHeaders ?? []) {
        headers[h.name] = h.value;
      }

      await client.putPresignedChunk(op.url, headers, slice, 120_000);
      totalBytes += bytesReadTotal;
      if (progress) {
        await progress.report(
          i + 1,
          uploadOperations.length,
          `Uploaded ${label} chunk ${i + 1}/${uploadOperations.length} (${bytesReadTotal} bytes)`,
        );
      }
    }
  } finally {
    await handle.close();
  }

  return { chunksUploaded: uploadOperations.length, totalBytes };
}

export interface DeliveryPollResult {
  state: string;
  polls: number;
  errors: unknown[];
  resource: JsonApiResource;
}

/**
 * Polls an Apple media/screenshot/build-upload-file resource until assetDeliveryState reaches COMPLETE
 * or enters a terminal FAILED state.
 */
export async function pollAssetDeliveryState(args: {
  client: AscHttpClient;
  getPath: string;
  timeoutSeconds?: number;
  intervalSeconds?: number;
  progress?: ProgressReporter;
  label?: string;
  sleepImpl?: (ms: number) => Promise<void>;
}): Promise<DeliveryPollResult> {
  const timeoutMs = (args.timeoutSeconds ?? 180) * 1000;
  const intervalMs = (args.intervalSeconds ?? 3) * 1000;
  const deadline = Date.now() + timeoutMs;
  const label = args.label ?? args.getPath;
  const sleepFn = args.sleepImpl ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let polls = 0;

  while (true) {
    polls += 1;
    const doc = await args.client.get<JsonApiDocument<JsonApiResource>>(args.getPath);
    const resource = doc.data;
    if (!resource) {
      throw new Error(`Resource not found while polling delivery state: ${args.getPath}`);
    }

    const delivery = (resource.attributes?.assetDeliveryState ?? {}) as {
      state?: string;
      errors?: unknown[];
    };
    const state = String(delivery.state ?? "UNKNOWN");
    const errors = Array.isArray(delivery.errors) ? delivery.errors : [];

    if (args.progress) {
      await args.progress.report(polls, undefined, `Processing ${label}: ${state}`);
    }

    if (state === "COMPLETE") {
      if (errors.length > 0) {
        throw new Error(
          `Asset reached COMPLETE with Apple validation errors: ${JSON.stringify(errors)}`,
        );
      }
      return { state, polls, errors, resource };
    }

    if (state === "FAILED") {
      throw new Error(
        `Apple asset processing FAILED for ${label}: ${JSON.stringify(errors.length > 0 ? errors : resource.attributes)}`,
      );
    }

    if (Date.now() + intervalMs > deadline) {
      throw new Error(
        `Timed out waiting for ${label} delivery state to reach COMPLETE (last state: ${state} after ${polls} poll(s)).`,
      );
    }

    await sleepFn(intervalMs);
  }
}
