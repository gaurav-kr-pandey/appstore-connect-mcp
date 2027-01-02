// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { closeSync, createReadStream, fstatSync, openSync, readSync } from "node:fs";
import { extname } from "node:path";

export interface ImageInspection {
  format: "png" | "jpeg";
  width: number;
  height: number;
  hasAlpha: boolean;
  fileSize: number;
}

export interface VideoInspection {
  format: "mp4" | "mov";
  mimeType: "video/mp4" | "video/quicktime";
  durationSeconds: number | null;
  fileSize: number;
}

export interface FileChecksums {
  fileSize: number;
  md5: string;
  sha256: string;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_HEADER_SCAN_BYTES = 512 * 1024;

function readBoundedFromPath(
  filePath: string,
  maxBytes: number,
  kindLabel: string,
): { buf: Buffer; fileSize: number } {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new Error(`${kindLabel} file not found: ${filePath}`);
    }
    throw err;
  }

  try {
    const stat = fstatSync(fd);
    const toRead = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { buf: offset === toRead ? buf : buf.subarray(0, offset), fileSize: stat.size };
  } finally {
    closeSync(fd);
  }
}

/**
 * Pure-JS PNG/JPEG header parser (zero native dependencies, descriptor-based with zero TOCTOU race).
 * Extracts exact pixel dimensions and detects alpha channels / tRNS transparency
 * so screenshots failing Apple's opaque-RGB requirement are caught before upload.
 */
export function inspectImageFile(filePath: string): ImageInspection {
  const { buf, fileSize } = readBoundedFromPath(filePath, MAX_HEADER_SCAN_BYTES, "Image");
  if (fileSize < 24 || buf.length < 24) {
    throw new Error(`Image file is too small (${fileSize} bytes): ${filePath}`);
  }

  // PNG check
  if (buf.subarray(0, 8).equals(PNG_SIG)) {
    const chunkType = buf.subarray(12, 16).toString("ascii");
    if (chunkType !== "IHDR") {
      throw new Error(`Invalid PNG header (expected IHDR, got '${chunkType}'): ${filePath}`);
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width <= 0 || height <= 0) {
      throw new Error(`Invalid PNG dimensions (${width}x${height}): ${filePath}`);
    }
    const colorType = buf[25];
    // PNG colorType: 4 = Grayscale+Alpha, 6 = Truecolour+Alpha
    let hasAlpha = colorType === 4 || colorType === 6;

    // Also scan chunks for tRNS transparency (palette/RGB transparency)
    if (!hasAlpha) {
      let offset = 8;
      while (offset + 8 <= buf.length) {
        const len = buf.readUInt32BE(offset);
        const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
        if (type === "tRNS") {
          hasAlpha = true;
          break;
        }
        if (type === "IDAT" || type === "IEND") break;
        offset += 12 + len;
      }
    }

    return { format: "png", width, height, hasAlpha, fileSize };
  }

  // JPEG check (SOI = FF D8)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      // Skip marker prefix and any optional 0xFF fill bytes (ITU-T.81 B.1.1.2)
      while (offset < buf.length && buf[offset] === 0xff) {
        offset += 1;
      }
      const marker = buf[offset];
      if (marker === undefined) break;
      offset += 1;
      if (
        marker === 0x00 ||
        marker === 0xd8 ||
        marker === 0xd9 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      ) {
        continue;
      }
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 <= buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width <= 0 || height <= 0) {
          throw new Error(`Invalid JPEG dimensions (${width}x${height}): ${filePath}`);
        }
        return { format: "jpeg", width, height, hasAlpha: false, fileSize };
      }
      offset += segLen;
    }
    throw new Error(`Could not locate JPEG SOF frame dimensions in: ${filePath}`);
  }

  throw new Error(
    `Unsupported image format for '${filePath}'. Apple App Store Connect requires opaque PNG or JPEG files.`,
  );
}

function readSliceAt(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const n = readSync(fd, buf, read, length - read, position + read);
    if (n <= 0) break;
    read += n;
  }
  return read === length ? buf : buf.subarray(0, read);
}

function parseMvhdDuration(boxBuf: Buffer, headerLen: number): number | null {
  if (boxBuf.length < headerLen + 20) return null;
  const version = boxBuf[headerLen];
  if (version === 0 && boxBuf.length >= headerLen + 20) {
    const timescale = boxBuf.readUInt32BE(headerLen + 12);
    const duration = boxBuf.readUInt32BE(headerLen + 16);
    return timescale > 0 ? Number((duration / timescale).toFixed(2)) : null;
  }
  if (version === 1 && boxBuf.length >= headerLen + 32) {
    const timescale = boxBuf.readUInt32BE(headerLen + 20);
    const duration = Number(boxBuf.readBigUInt64BE(headerLen + 24));
    return timescale > 0 ? Number((duration / timescale).toFixed(2)) : null;
  }
  return null;
}

function findMvhdDurationInBoxes(
  fd: number,
  rangeStart: number,
  rangeEnd: number,
  depth = 0,
): number | null {
  let pos = rangeStart;
  let boxesVisited = 0;
  while (pos + 8 <= rangeEnd && boxesVisited < 512) {
    boxesVisited += 1;
    const hdr = readSliceAt(fd, pos, Math.min(16, rangeEnd - pos));
    if (hdr.length < 8) break;

    const size32 = hdr.readUInt32BE(0);
    const boxType = hdr.subarray(4, 8).toString("ascii");
    let headerLen = 8;
    let boxSize = size32;
    if (size32 === 1) {
      if (hdr.length < 16) break;
      boxSize = Number(hdr.readBigUInt64BE(8));
      headerLen = 16;
    } else if (size32 === 0) {
      boxSize = rangeEnd - pos;
    }

    if (!Number.isSafeInteger(boxSize) || boxSize < headerLen || pos + boxSize > rangeEnd) {
      break;
    }

    if (boxType === "mvhd") {
      const mvhdSlice = readSliceAt(fd, pos, Math.min(boxSize, 128));
      return parseMvhdDuration(mvhdSlice, headerLen);
    }
    if (boxType === "moov" && depth === 0) {
      const nested = findMvhdDurationInBoxes(fd, pos + headerLen, pos + boxSize, 1);
      if (nested !== null) return nested;
    }

    pos += boxSize;
  }
  return null;
}

/**
 * Pure-JS ISO BMFF (MP4 / MOV) inspector: verifies ftyp header and walks ISO BMFF boxes
 * on a single open file descriptor to locate moov/mvhd duration even when moov is placed
 * at the end of multi-hundred-MB recordings (non-faststart QuickTime/ScreenRecorder exports).
 */
export function inspectVideoFile(filePath: string): VideoInspection {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new Error(`Video file not found: ${filePath}`);
    }
    throw err;
  }

  try {
    const stat = fstatSync(fd);
    const fileSize = stat.size;
    if (fileSize < 32) {
      throw new Error(`Video file is too small (${fileSize} bytes): ${filePath}`);
    }

    const head = readSliceAt(fd, 0, 32);
    if (head.length < 32) {
      throw new Error(`Video file is too small (${head.length} bytes): ${filePath}`);
    }

    const ext = extname(filePath).toLowerCase();
    const format: "mp4" | "mov" = ext === ".mov" ? "mov" : "mp4";
    const mimeType = format === "mov" ? "video/quicktime" : "video/mp4";

    const ftyp = head.subarray(4, 8).toString("ascii");
    if (ftyp !== "ftyp") {
      throw new Error(`Invalid video file (missing ISO BMFF 'ftyp' header): ${filePath}`);
    }

    const durationSeconds = findMvhdDurationInBoxes(fd, 0, fileSize, 0);
    return { format, mimeType, durationSeconds, fileSize };
  } finally {
    closeSync(fd);
  }
}

/**
 * Streams a local file to compute fileSize, MD5 hex, and SHA-256 hex without loading huge builds into RAM.
 */
export async function computeFileChecksums(filePath: string): Promise<FileChecksums> {
  const md5 = createHash("md5");
  const sha256 = createHash("sha256");
  let fileSize = 0;

  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      fileSize += buf.length;
      md5.update(buf);
      sha256.update(buf);
    });
    stream.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        reject(new Error(`File not found: ${filePath}`));
      } else {
        reject(err);
      }
    });
    stream.on("end", () => resolve());
  });

  if (fileSize <= 0) {
    throw new Error(`File is empty (0 bytes): ${filePath}`);
  }

  return {
    fileSize,
    md5: md5.digest("hex"),
    sha256: sha256.digest("hex"),
  };
}
