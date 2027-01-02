// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { basename } from "node:path";
import { z } from "zod";
import type { AscHttpClient, JsonApiDocument, JsonApiResource } from "../client/http.js";
import { expandHome } from "../config.js";
import { runGuardedWrite } from "../security/write-gate.js";
import { okResult, type ProgressReporter, type RegisteredToolSpec } from "../tools/types.js";
import {
  type AppleUploadOperation,
  executeUploadOperations,
  pollAssetDeliveryState,
} from "../upload/chunked-uploader.js";
import {
  computeFileChecksums,
  inspectImageFile,
  inspectVideoFile,
} from "../upload/media-inspector.js";

const writeGateSchema = {
  dryRun: z
    .boolean()
    .optional()
    .describe("Validate local media & preview upload without modifying Apple."),
  confirm: z.boolean().optional().describe("Must be strict JSON boolean true to execute writes."),
  reason: z.string().optional().describe("Human-readable reason recorded in the JSONL audit log."),
};

async function resolveOrCreateMediaSet(args: {
  client: AscHttpClient;
  assetKind: "screenshot" | "preview";
  versionLocalizationId: string;
  displayType: string;
  createIfMissing: boolean;
}): Promise<{ setId: string; created: boolean; existingAssetIds: string[] }> {
  const { client, assetKind, versionLocalizationId, displayType, createIfMissing } = args;
  const listPath =
    assetKind === "screenshot"
      ? `/v1/appStoreVersionLocalizations/${versionLocalizationId}/appScreenshotSets`
      : `/v1/appStoreVersionLocalizations/${versionLocalizationId}/appPreviewSets`;
  const relKey = assetKind === "screenshot" ? "appScreenshots" : "appPreviews";
  const typeAttr = assetKind === "screenshot" ? "screenshotDisplayType" : "previewType";

  const setsDoc = await client.get<JsonApiDocument<JsonApiResource[]>>(listPath, {
    include: relKey,
    [`limit[${relKey}]`]: 50,
    limit: 50,
  });
  const sets = Array.isArray(setsDoc.data) ? setsDoc.data : [];
  const existing = sets.find((s) => s.attributes?.[typeAttr] === displayType);
  if (existing) {
    const refs =
      (existing.relationships?.[relKey]?.data as Array<{ id: string }> | undefined) ?? [];
    return { setId: existing.id, created: false, existingAssetIds: refs.map((r) => r.id) };
  }

  if (!createIfMissing) {
    return { setId: "(will_create_set)", created: true, existingAssetIds: [] };
  }

  const createPath = assetKind === "screenshot" ? "/v1/appScreenshotSets" : "/v1/appPreviewSets";
  const setType = assetKind === "screenshot" ? "appScreenshotSets" : "appPreviewSets";
  const createdDoc = await client.post<JsonApiDocument<JsonApiResource>>(createPath, {
    data: {
      type: setType,
      attributes: { [typeAttr]: displayType },
      relationships: {
        appStoreVersionLocalization: {
          data: { type: "appStoreVersionLocalizations", id: versionLocalizationId },
        },
      },
    },
  });
  const setId = createdDoc.data?.id;
  if (!setId) throw new Error(`Apple did not return ${setType} ID.`);
  return { setId, created: true, existingAssetIds: [] };
}

async function performAtomicMediaUpload(args: {
  client: AscHttpClient;
  assetKind: "screenshot" | "preview";
  setId: string;
  filePath: string;
  md5: string;
  fileSize: number;
  mimeType?: string;
  previewFrameTimeCode?: string;
  progress: ProgressReporter;
  pollIntervalSeconds?: number;
}): Promise<{ assetId: string; deliveryState: string; chunksUploaded: number }> {
  const { client, assetKind, setId, filePath, md5, fileSize, progress } = args;
  const fileName = basename(filePath);
  const resourceType = assetKind === "screenshot" ? "appScreenshots" : "appPreviews";
  const setRelKey = assetKind === "screenshot" ? "appScreenshotSet" : "appPreviewSet";
  const setType = assetKind === "screenshot" ? "appScreenshotSets" : "appPreviewSets";

  const reserveAttrs: Record<string, unknown> = { fileName, fileSize };
  if (assetKind === "preview") {
    if (args.mimeType) reserveAttrs.mimeType = args.mimeType;
    if (args.previewFrameTimeCode) reserveAttrs.previewFrameTimeCode = args.previewFrameTimeCode;
  }

  const reserved = await client.post<JsonApiDocument<JsonApiResource>>(`/v1/${resourceType}`, {
    data: {
      type: resourceType,
      attributes: reserveAttrs,
      relationships: { [setRelKey]: { data: { type: setType, id: setId } } },
    },
  });
  const assetId = reserved.data?.id;
  if (!assetId) throw new Error(`Apple did not return ${resourceType} ID.`);

  const uploadOps = (reserved.data?.attributes?.uploadOperations ?? []) as AppleUploadOperation[];
  const uploadStats = await executeUploadOperations({
    client,
    filePath,
    uploadOperations: uploadOps,
    progress,
    label: fileName,
  });

  const commitAttrs: Record<string, unknown> = { uploaded: true, sourceFileChecksum: md5 };
  if (assetKind === "preview" && args.previewFrameTimeCode) {
    commitAttrs.previewFrameTimeCode = args.previewFrameTimeCode;
  }
  await client.patch(`/v1/${resourceType}/${assetId}`, {
    data: { type: resourceType, id: assetId, attributes: commitAttrs },
  });

  const polled = await pollAssetDeliveryState({
    client,
    getPath: `/v1/${resourceType}/${assetId}`,
    timeoutSeconds: 180,
    intervalSeconds: args.pollIntervalSeconds ?? 3,
    progress,
    label: fileName,
  });

  return { assetId, deliveryState: polled.state, chunksUploaded: uploadStats.chunksUploaded };
}

function validateLocalMedia(args: {
  assetKind: "screenshot" | "preview";
  filePath: string;
  expectedWidth?: number;
  expectedHeight?: number;
  allowAlpha?: boolean;
}) {
  if (args.assetKind === "screenshot") {
    const info = inspectImageFile(args.filePath);
    if (info.hasAlpha && args.allowAlpha !== true) {
      throw new Error(
        `Screenshot '${basename(args.filePath)}' contains an alpha/transparency channel (${info.format}, ${info.width}x${info.height}). Apple App Store Connect rejects screenshots with alpha channels. Flatten to opaque RGB first or pass allowAlpha=true.`,
      );
    }
    if (args.expectedWidth && info.width !== args.expectedWidth) {
      throw new Error(
        `Screenshot width ${info.width}px does not match expectedWidth ${args.expectedWidth}px.`,
      );
    }
    if (args.expectedHeight && info.height !== args.expectedHeight) {
      throw new Error(
        `Screenshot height ${info.height}px does not match expectedHeight ${args.expectedHeight}px.`,
      );
    }
    return { kind: "screenshot" as const, ...info };
  }

  const video = inspectVideoFile(args.filePath);
  if (
    video.durationSeconds !== null &&
    (video.durationSeconds < 15 || video.durationSeconds > 30)
  ) {
    throw new Error(
      `App Preview duration is ${video.durationSeconds}s. Apple requires App Previews to be between 15 and 30 seconds.`,
    );
  }
  return { kind: "preview" as const, ...video };
}

export function createMediaWriteTools(): RegisteredToolSpec[] {
  return [
    {
      name: "asc_upload_media_asset",
      toolset: "media",
      isWrite: true,
      description:
        "Atomic 5-step screenshot or App Preview video upload: validates local PNG/JPEG (dimensions + zero alpha channel) or MP4/MOV (15-30s duration), computes MD5, reserves asset, uploads chunks with progress notifications, commits, and polls until assetDeliveryState=COMPLETE.",
      annotations: {
        title: "Upload Screenshot or App Preview Video (Atomic 5-Step)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        versionLocalizationId: z.string().min(1).describe("App Store Version Localization UUID."),
        assetKind: z
          .enum(["screenshot", "preview"])
          .describe("Whether uploading a screenshot or App Preview video."),
        displayType: z
          .string()
          .min(1)
          .describe(
            "Apple display/preview type (e.g. 'APP_DESKTOP', 'APP_IPHONE_67', 'DESKTOP', 'IPHONE_67').",
          ),
        filePath: z
          .string()
          .min(1)
          .describe("Local path to PNG/JPEG screenshot or MP4/MOV preview."),
        expectedWidth: z.number().int().positive().optional(),
        expectedHeight: z.number().int().positive().optional(),
        allowAlpha: z.boolean().optional().describe("Override opaque-RGB check (not recommended)."),
        previewFrameTimeCode: z
          .string()
          .regex(/^\d{2}:\d{2}:\d{2}:\d{2}$/, "Expected HH:MM:SS:FF timecode.")
          .optional()
          .describe("Optional poster frame timecode for App Previews (e.g. '00:00:05:00')."),
        ...writeGateSchema,
      },
      async handler(args, ctx, progress) {
        const versionLocalizationId = String(args.versionLocalizationId);
        const assetKind = args.assetKind as "screenshot" | "preview";
        const displayType = String(args.displayType);
        const filePath = expandHome(String(args.filePath));

        const inspection = validateLocalMedia({
          assetKind,
          filePath,
          expectedWidth: args.expectedWidth as number | undefined,
          expectedHeight: args.expectedHeight as number | undefined,
          allowAlpha: args.allowAlpha as boolean | undefined,
        });
        const checksums = await computeFileChecksums(filePath);
        const client = ctx.getClient();

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_upload_media_asset",
          method: "POST",
          path: assetKind === "screenshot" ? "/v1/appScreenshots" : "/v1/appPreviews",
          resourceId: versionLocalizationId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({
            versionLocalizationId,
            assetKind,
            displayType,
            fileName: basename(filePath),
            inspection,
            md5: checksums.md5,
          }),
          execute: async () => {
            const setInfo = await resolveOrCreateMediaSet({
              client,
              assetKind,
              versionLocalizationId,
              displayType,
              createIfMissing: true,
            });
            const uploaded = await performAtomicMediaUpload({
              client,
              assetKind,
              setId: setInfo.setId,
              filePath,
              md5: checksums.md5,
              fileSize: checksums.fileSize,
              mimeType: inspection.kind === "preview" ? inspection.mimeType : undefined,
              previewFrameTimeCode: args.previewFrameTimeCode as string | undefined,
              progress,
            });
            return {
              versionLocalizationId,
              setId: setInfo.setId,
              setCreated: setInfo.created,
              inspection,
              ...uploaded,
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run validated ${assetKind} '${basename(filePath)}' (${checksums.fileSize} bytes, MD5 verified).`
            : `Uploaded ${assetKind} '${basename(filePath)}' -> ${String((result as { deliveryState?: string }).deliveryState)} (ID: ${String((result as { assetId?: string }).assetId)}).`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_replace_media_slot",
      toolset: "media",
      isWrite: true,
      description:
        "Safely replace a screenshot or preview video in-place: validates & uploads the new asset until COMPLETE first, reorders it into the exact display slot of the old asset, and only then deletes the replaced asset.",
      annotations: {
        title: "Replace Screenshot or Preview Slot In-Place",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        versionLocalizationId: z.string().min(1).describe("App Store Version Localization UUID."),
        assetKind: z.enum(["screenshot", "preview"]),
        displayType: z.string().min(1).describe("Display/preview set type (e.g. 'APP_DESKTOP')."),
        replaceAssetId: z
          .string()
          .min(1)
          .describe("Existing screenshot/preview ID to replace in-place."),
        filePath: z.string().min(1).describe("Local path to the replacement media file."),
        allowAlpha: z.boolean().optional(),
        deleteFirstWhenFull: z
          .boolean()
          .optional()
          .describe(
            "Required true when replacing a slot in a full set (10 screenshots or 3 previews), deleting the old slot before reserving the replacement.",
          ),
        previewFrameTimeCode: z
          .string()
          .regex(/^\d{2}:\d{2}:\d{2}:\d{2}$/)
          .optional(),
        ...writeGateSchema,
      },
      async handler(args, ctx, progress) {
        const versionLocalizationId = String(args.versionLocalizationId);
        const assetKind = args.assetKind as "screenshot" | "preview";
        const displayType = String(args.displayType);
        const replaceAssetId = String(args.replaceAssetId);
        const filePath = expandHome(String(args.filePath));
        const maxSlots = assetKind === "screenshot" ? 10 : 3;

        const inspection = validateLocalMedia({
          assetKind,
          filePath,
          allowAlpha: args.allowAlpha as boolean | undefined,
        });
        const checksums = await computeFileChecksums(filePath);
        const client = ctx.getClient();

        const setInfo = await resolveOrCreateMediaSet({
          client,
          assetKind,
          versionLocalizationId,
          displayType,
          createIfMissing: false,
        });
        const slotIndex = setInfo.existingAssetIds.indexOf(replaceAssetId);
        if (slotIndex < 0) {
          throw new Error(
            `Asset '${replaceAssetId}' was not found in ${displayType} set '${setInfo.setId}'. Current order: ${setInfo.existingAssetIds.join(", ") || "(empty)"}`,
          );
        }

        const isSetAtCapacity = setInfo.existingAssetIds.length >= maxSlots;
        if (isSetAtCapacity && args.deleteFirstWhenFull !== true) {
          throw new Error(
            `Set '${setInfo.setId}' (${displayType}) is already at Apple's maximum capacity (${setInfo.existingAssetIds.length}/${maxSlots} ${assetKind}s). Reserving a replacement before deleting would fail with HTTP 409. Pass deleteFirstWhenFull=true to delete '${replaceAssetId}' first, then upload and reorder into slot #${slotIndex + 1}.`,
          );
        }

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_replace_media_slot",
          method: "PATCH",
          path:
            assetKind === "screenshot"
              ? `/v1/appScreenshotSets/${setInfo.setId}/relationships/appScreenshots`
              : `/v1/appPreviewSets/${setInfo.setId}/relationships/appPreviews`,
          resourceId: replaceAssetId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({
            setId: setInfo.setId,
            slotPosition: slotIndex + 1,
            replaceAssetId,
            newFile: basename(filePath),
            isSetAtCapacity,
            deleteFirst: isSetAtCapacity,
            inspection,
            plan: isSetAtCapacity
              ? [
                  `1. Delete old asset '${replaceAssetId}' first (set at ${setInfo.existingAssetIds.length}/${maxSlots} max capacity)`,
                  "2. Upload and commit new asset, poll until COMPLETE",
                  `3. Reorder set so new asset takes slot #${slotIndex + 1}`,
                ]
              : [
                  "1. Upload and commit new asset, poll until COMPLETE",
                  `2. Reorder set so new asset takes slot #${slotIndex + 1}`,
                  `3. Delete old asset '${replaceAssetId}'`,
                ],
          }),
          execute: async () => {
            const resourceType = assetKind === "screenshot" ? "appScreenshots" : "appPreviews";
            const setPath =
              assetKind === "screenshot"
                ? `/v1/appScreenshotSets/${setInfo.setId}/relationships/appScreenshots`
                : `/v1/appPreviewSets/${setInfo.setId}/relationships/appPreviews`;

            if (isSetAtCapacity) {
              await client.delete(`/v1/${resourceType}/${replaceAssetId}`);
              let uploadedAssetId: string | null = null;
              try {
                const uploaded = await performAtomicMediaUpload({
                  client,
                  assetKind,
                  setId: setInfo.setId,
                  filePath,
                  md5: checksums.md5,
                  fileSize: checksums.fileSize,
                  mimeType: inspection.kind === "preview" ? inspection.mimeType : undefined,
                  previewFrameTimeCode: args.previewFrameTimeCode as string | undefined,
                  progress,
                });
                uploadedAssetId = uploaded.assetId;
                const finalOrder = [...setInfo.existingAssetIds];
                finalOrder[slotIndex] = uploaded.assetId;
                await client.patch(setPath, {
                  data: finalOrder.map((id) => ({ type: resourceType, id })),
                });
                return {
                  setId: setInfo.setId,
                  slotPosition: slotIndex + 1,
                  replacedAssetId: replaceAssetId,
                  newAssetId: uploaded.assetId,
                  deletedFirst: true,
                  finalOrder,
                };
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                const recoveryHint = uploadedAssetId
                  ? `Old ${assetKind} '${replaceAssetId}' was deleted and new ${assetKind} '${uploadedAssetId}' reached COMPLETE in set '${setInfo.setId}', but reorder failed; recover with asc_reorder_media.`
                  : `Old ${assetKind} '${replaceAssetId}' was already deleted from set '${setInfo.setId}' before replacement upload failed; re-run asc_upload_media_asset + asc_reorder_media to restore slot #${slotIndex + 1}.`;
                throw new Error(`${msg} (Recovery note: ${recoveryHint})`);
              }
            }

            const uploaded = await performAtomicMediaUpload({
              client,
              assetKind,
              setId: setInfo.setId,
              filePath,
              md5: checksums.md5,
              fileSize: checksums.fileSize,
              mimeType: inspection.kind === "preview" ? inspection.mimeType : undefined,
              previewFrameTimeCode: args.previewFrameTimeCode as string | undefined,
              progress,
            });

            // Reorder: place new asset in old slot (keep old at end before deleting)
            const newOrder = [...setInfo.existingAssetIds];
            newOrder[slotIndex] = uploaded.assetId;
            newOrder.push(replaceAssetId);

            try {
              await client.patch(setPath, {
                data: newOrder.map((id) => ({ type: resourceType, id })),
              });
              await client.delete(`/v1/${resourceType}/${replaceAssetId}`);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              throw new Error(
                `${msg} (Note: newly uploaded ${assetKind} '${uploaded.assetId}' reached COMPLETE in set '${setInfo.setId}'; recover with asc_reorder_media / asc_delete_media_asset.)`,
              );
            }

            return {
              setId: setInfo.setId,
              slotPosition: slotIndex + 1,
              replacedAssetId: replaceAssetId,
              newAssetId: uploaded.assetId,
              deletedFirst: false,
              finalOrder: newOrder.filter((id) => id !== replaceAssetId),
            };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would replace ${assetKind} slot #${slotIndex + 1} ('${replaceAssetId}') with '${basename(filePath)}'.`
            : `Replaced ${assetKind} slot #${slotIndex + 1} ('${replaceAssetId}') with '${String((result as { newAssetId?: string }).newAssetId)}'.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_reorder_media",
      toolset: "media",
      isWrite: true,
      description:
        "Reorder screenshots inside an appScreenshotSet or videos inside an appPreviewSet to an exact ordered list of asset IDs.",
      annotations: {
        title: "Reorder Screenshots or App Previews",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        assetKind: z.enum(["screenshot", "preview"]),
        setId: z.string().min(1).describe("appScreenshotSet or appPreviewSet UUID."),
        orderedAssetIds: z
          .array(z.string().min(1))
          .min(1)
          .describe("Complete ordered list of asset IDs in desired storefront display order."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const assetKind = args.assetKind as "screenshot" | "preview";
        const setId = String(args.setId);
        const ids = args.orderedAssetIds as string[];
        const resourceType = assetKind === "screenshot" ? "appScreenshots" : "appPreviews";
        const path =
          assetKind === "screenshot"
            ? `/v1/appScreenshotSets/${setId}/relationships/appScreenshots`
            : `/v1/appPreviewSets/${setId}/relationships/appPreviews`;
        const body = { data: ids.map((id) => ({ type: resourceType, id })) };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_reorder_media",
          method: "PATCH",
          path,
          resourceId: setId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ setId, assetKind, orderedAssetIds: ids, body }),
          execute: async () => {
            const client = ctx.getClient();
            await client.patch(path, body);
            return { setId, assetKind, orderedAssetIds: ids };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would reorder ${ids.length} ${assetKind}(s) in set '${setId}'.`
            : `Reordered ${ids.length} ${assetKind}(s) in set '${setId}'.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_delete_media_asset",
      toolset: "media",
      isWrite: true,
      description: "Delete a specific App Store screenshot or App Preview video by asset ID.",
      annotations: {
        title: "Delete Screenshot or App Preview Video",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        assetKind: z.enum(["screenshot", "preview"]),
        assetId: z.string().min(1).describe("appScreenshot or appPreview UUID to delete."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const assetKind = args.assetKind as "screenshot" | "preview";
        const assetId = String(args.assetId);
        const path =
          assetKind === "screenshot"
            ? `/v1/appScreenshots/${assetId}`
            : `/v1/appPreviews/${assetId}`;

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_delete_media_asset",
          method: "DELETE",
          path,
          resourceId: assetId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ assetKind, assetId, path }),
          execute: async () => {
            const client = ctx.getClient();
            await client.delete(path);
            return { assetKind, assetId, deleted: true };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would delete ${assetKind} '${assetId}'.`
            : `Deleted ${assetKind} '${assetId}'.`,
          { dryRun, ...result },
        );
      },
    },
    {
      name: "asc_set_preview_poster_frame",
      toolset: "media",
      isWrite: true,
      description:
        "Set the App Preview video poster frame (previewFrameTimeCode in HH:MM:SS:FF) after verifying the preview video has reached assetDeliveryState=COMPLETE.",
      annotations: {
        title: "Set App Preview Video Poster Frame",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        previewId: z.string().min(1).describe("App Preview UUID."),
        previewFrameTimeCode: z
          .string()
          .regex(/^\d{2}:\d{2}:\d{2}:\d{2}$/, "Expected HH:MM:SS:FF timecode (e.g. '00:00:05:00').")
          .describe("Poster frame timecode in HH:MM:SS:FF format."),
        ...writeGateSchema,
      },
      async handler(args, ctx) {
        const previewId = String(args.previewId);
        const timeCode = String(args.previewFrameTimeCode);
        const client = ctx.getClient();

        const current = await client.get<JsonApiDocument<JsonApiResource>>(
          `/v1/appPreviews/${previewId}`,
        );
        const deliveryState = String(
          ((current.data?.attributes?.assetDeliveryState ?? {}) as { state?: string }).state ??
            "UNKNOWN",
        );
        if (deliveryState !== "COMPLETE") {
          throw new Error(
            `App Preview '${previewId}' is in state '${deliveryState}'. Wait until assetDeliveryState reaches COMPLETE before setting previewFrameTimeCode.`,
          );
        }

        const path = `/v1/appPreviews/${previewId}`;
        const body = {
          data: {
            type: "appPreviews",
            id: previewId,
            attributes: { previewFrameTimeCode: timeCode },
          },
        };

        const { dryRun, result } = await runGuardedWrite({
          tool: "asc_set_preview_poster_frame",
          method: "PATCH",
          path,
          resourceId: previewId,
          dryRun: args.dryRun === true,
          confirm: args.confirm,
          reason: args.reason,
          auditLogger: ctx.auditLogger,
          preview: () => ({ previewId, deliveryState, previewFrameTimeCode: timeCode, body }),
          execute: async () => {
            await client.patch(path, body);
            return { previewId, previewFrameTimeCode: timeCode, updated: true };
          },
        });

        return okResult(
          dryRun
            ? `Dry-run: would set poster frame '${timeCode}' on App Preview '${previewId}'.`
            : `Set poster frame '${timeCode}' on App Preview '${previewId}'.`,
          { dryRun, ...result },
        );
      },
    },
  ];
}
