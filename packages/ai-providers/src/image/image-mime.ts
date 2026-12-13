/**
 * The MIME type of generated image bytes, read from their leading bytes.
 * Providers that answer with base64 do not say which format they encoded
 * (and some can be asked for JPEG or WebP), so an adapter labels each image
 * by what it is, falling back to the provider's usual format only for bytes
 * it does not recognize.
 */
export function imageMimeOf(bytes: Uint8Array, fallback: string): string {
  const at = (index: number) => bytes[index];
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes.length >= 8 && at(0) === 0x89 && ascii(1, 4) === "PNG" && at(4) === 0x0d && at(5) === 0x0a && at(6) === 0x1a && at(7) === 0x0a) return "image/png";
  if (bytes.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(ascii(0, 6))) return "image/gif";
  return fallback;
}
