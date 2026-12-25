/**
 * Serves `/media/*` with byte ranges. Cloudflare's static assets answer a
 * Range request with the whole file and a 200, and Safari does not play a
 * <video> from a server that does that. Every other path is a plain static
 * asset and never reaches this Worker (`run_worker_first` in wrangler.jsonc).
 */

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

type Range = { start: number; end: number };

/**
 * The inclusive byte range a `Range` header asks for, `"unsatisfiable"`, or
 * `null` when the header should be ignored (absent, malformed, or several
 * ranges, which a server may answer with the whole file).
 */
function parseRange(header: string | null, size: number): Range | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (suffix === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (match[2] && Number(match[2]) < start) return null;
  return start >= size ? "unsatisfiable" : { start, end };
}

const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const asset = await env.ASSETS.fetch(request);
    const rangeHeader = request.headers.get("Range");
    // A range of a file that has changed since the viewer's first request
    // would splice two versions together, so it gets the whole new file.
    const ifRange = request.headers.get("If-Range");
    const changed = ifRange !== null && ifRange !== asset.headers.get("ETag");

    if (asset.status !== 200) return asset;
    const headers = new Headers(asset.headers);
    headers.set("Accept-Ranges", "bytes");
    if (request.method !== "GET" || !rangeHeader || changed) {
      return new Response(asset.body, { status: 200, headers });
    }

    // The asset arrives without a length, so it is read to learn its size.
    // An asset is at most 25 MiB, well inside a Worker's 128 MB.
    const file = await asset.arrayBuffer();
    const size = file.byteLength;
    const range = parseRange(rangeHeader, size);
    if (range === null) return new Response(file, { status: 200, headers });
    if (range === "unsatisfiable") {
      headers.set("Content-Range", `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
    return new Response(file.slice(range.start, range.end + 1), { status: 206, headers });
  },
};

export default worker;
