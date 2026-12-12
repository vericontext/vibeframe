/**
 * The mock image provider: a deterministic PNG drawn from the request.
 *
 * It exists so the contract can be exercised end to end without a key or a
 * paid call. The pixels derive from the sha256 of the canonical request
 * (operation, prompt, width, height, seed; not the output path), so the same
 * request always gives the same bytes. It is local to the execution module
 * and is never registered with the provider registry, resolver, or catalog.
 */

import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

export interface MockImageRequest {
  prompt: string;
  width: number;
  height: number;
  seed?: number;
}

/** The request as a stable string: fixed key order, no output path. */
export function canonicalMockRequest(request: MockImageRequest): string {
  return JSON.stringify({
    operation: "image.generate",
    provider: "mock",
    prompt: request.prompt,
    width: request.width,
    height: request.height,
    seed: request.seed ?? 0,
  });
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (ISO 3309), as PNG chunks use it. */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/**
 * Encode the mock image as an 8-bit RGB PNG: a diagonal gradient between
 * two colours from the request digest, crossed by a checker whose cell
 * size and strength also come from the digest.
 */
export function renderMockPng(request: MockImageRequest): Buffer {
  const { width, height } = request;
  const digest = createHash("sha256").update(canonicalMockRequest(request)).digest();
  const from = [digest[0], digest[1], digest[2]];
  const to = [digest[3], digest[4], digest[5]];
  const cell = 8 + (digest[6] % 56);
  const strength = 16 + (digest[7] % 48);

  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  const span = Math.max(1, width + height - 2);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const t = (x + y) / span;
      const shade = (Math.floor(x / cell) + Math.floor(y / cell)) % 2 === 0 ? strength : -strength;
      for (let c = 0; c < 3; c++) {
        const value = Math.round(from[c] + (to[c] - from[c]) * t) + shade;
        raw[row + 1 + x * 3 + c] = Math.max(0, Math.min(255, value));
      }
    }
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: RGB
  header[10] = 0; // compression
  header[11] = 0; // filter method
  header[12] = 0; // no interlace
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
