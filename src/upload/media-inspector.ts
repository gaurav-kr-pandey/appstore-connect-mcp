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
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buf[offset + 1];
      if (marker === undefined) break;
      if (
        marker === 0xd8 ||
        marker === 0xd9 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      ) {
        offset += 2;
        continue;
      }
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 9 <= buf.length) {
        const height = buf.readUInt16BE(offset + 5);
        const width = buf.readUInt16BE(offset + 7);
        return { format: "jpeg", width, height, hasAlpha: false, fileSize };
      }
      offset += 2 + segLen;
    }
    throw new Error(`Could not locate JPEG SOF frame dimensions in: ${filePath}`);
  }

  throw new Error(
    `Unsupported image format for '${filePath}'. Apple App Store Connect requires opaque PNG or JPEG files.`,
  );
}

/**
 * Pure-JS ISO BMFF (MP4 / MOV) inspector: verifies ftyp header and parses mvhd duration.
 */
export function inspectVideoFile(filePath: string): VideoInspection {
  const { buf, fileSize } = readBoundedFromPath(filePath, MAX_HEADER_SCAN_BYTES, "Video");
  if (fileSize < 32 || buf.length < 32) {
    throw new Error(`Video file is too small (${fileSize} bytes): ${filePath}`);
  }
  const ext = extname(filePath).toLowerCase();
  const format: "mp4" | "mov" = ext === ".mov" ? "mov" : "mp4";
  const mimeType = format === "mov" ? "video/quicktime" : "video/mp4";

  const ftyp = buf.subarray(4, 8).toString("ascii");
  if (ftyp !== "ftyp") {
    throw new Error(`Invalid video file (missing ISO BMFF 'ftyp' header): ${filePath}`);
  }

  let durationSeconds: number | null = null;
  const mvhdIdx = buf.indexOf(Buffer.from("mvhd", "ascii"));
  if (mvhdIdx >= 4 && mvhdIdx + 28 <= buf.length) {
    const version = buf[mvhdIdx + 4];
    if (version === 0 && mvhdIdx + 24 <= buf.length) {
      const timescale = buf.readUInt32BE(mvhdIdx + 16);
      const duration = buf.readUInt32BE(mvhdIdx + 20);
      if (timescale > 0) durationSeconds = Number((duration / timescale).toFixed(2));
    } else if (version === 1 && mvhdIdx + 36 <= buf.length) {
      const timescale = buf.readUInt32BE(mvhdIdx + 24);
      const duration = Number(buf.readBigUInt64BE(mvhdIdx + 28));
      if (timescale > 0) durationSeconds = Number((duration / timescale).toFixed(2));
    }
  }

  return { format, mimeType, durationSeconds, fileSize };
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
