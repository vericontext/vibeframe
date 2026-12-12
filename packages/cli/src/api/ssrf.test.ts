/**
 * The SSRF guard for remote artifact URLs. Every connection goes through an
 * injected `request` that records it and answers from a fake, and host
 * names resolve through a stub, so nothing touches a network. A refused URL
 * records zero requests: loopback (`127.0.0.1`, `localhost`, `[::1]`),
 * link-local (`169.254.169.254`), the private ranges, an IPv6 unique-local
 * address, an IPv4-mapped loopback, a name the stub resolves to a private
 * address (alone or beside a public one), and a non-http scheme. A public
 * URL that redirects to a private address records one request, to the
 * public host only. A URL on a public address is fetched and its bytes are
 * stored under their sha256.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { putArtifact } from "../jobs/artifact-store.js";
import { RemoteFetchError, assertPublicUrl, defaultRemoteRequest, fetchRemote, isBlockedAddress, type HostResolver, type RemoteRequest, type RemoteRequestInput } from "./ssrf.js";

const PUBLIC = "93.184.215.14";
const PUBLIC_V6 = "2606:2800:21f:cb07:6820:80da:af6b:8b2c";

/** The stub DNS: names to addresses; anything else does not resolve. */
const DNS: Record<string, string[]> = {
  "files.example": [PUBLIC],
  "v6.example": [PUBLIC_V6],
  "internal.example": ["10.1.2.3"],
  "metadata.example": ["169.254.169.254"],
  "split.example": [PUBLIC, "192.168.1.10"],
  "mapped.example": ["::ffff:127.0.0.1"],
};

const resolve: HostResolver = async (host) => {
  const found = DNS[host];
  if (!found) throw new Error(`ENOTFOUND ${host}`);
  return found.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
};

interface FakeReply {
  status: number;
  headers?: Record<string, string>;
  body?: Buffer;
}

let attempts: RemoteRequestInput[];
let replies: Map<string, FakeReply>;

/** The fake remote: records every attempted connection and answers by URL. */
const request: RemoteRequest = async (input) => {
  attempts.push(input);
  const reply = replies.get(input.url.href) ?? { status: 404 };
  const body = reply.body ?? Buffer.alloc(0);
  return {
    status: reply.status,
    headers: { "content-length": String(body.length), ...reply.headers },
    body: (async function* () {
      yield body;
    })(),
    discard: () => undefined,
  };
};

let stateDir: string;

beforeEach(() => {
  attempts = [];
  replies = new Map();
  stateDir = mkdtempSync(join(tmpdir(), "vibe-ssrf-"));
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

async function refusal(url: string): Promise<RemoteFetchError> {
  try {
    await fetchRemote(url, { resolve, request });
  } catch (error) {
    if (error instanceof RemoteFetchError) return error;
    throw error;
  }
  throw new Error(`expected ${url} to be refused`);
}

describe("fetchRemote refuses non-public targets before any request", () => {
  const refused: Array<[string, string]> = [
    ["http://127.0.0.1/a.png", "loopback IPv4"],
    ["http://127.1/a.png", "short-form loopback"],
    ["http://2130706433/a.png", "decimal loopback"],
    ["http://0x7f000001/a.png", "hex loopback"],
    ["http://0177.0.0.1/a.png", "octal loopback"],
    ["http://localhost:8080/a.png", "localhost"],
    ["http://api.localhost/a.png", "a .localhost name"],
    ["http://[::1]/a.png", "IPv6 loopback"],
    ["http://169.254.169.254/latest/meta-data/", "link-local metadata"],
    ["http://10.0.0.5/a.png", "10/8"],
    ["http://172.16.4.2/a.png", "172.16/12"],
    ["http://172.31.255.255/a.png", "top of 172.16/12"],
    ["http://192.168.0.10/a.png", "192.168/16"],
    ["http://100.64.0.1/a.png", "carrier-grade NAT"],
    ["http://0.0.0.0/a.png", "unspecified"],
    ["http://[fd12:3456:789a::1]/a.png", "IPv6 unique-local (fc00::/7)"],
    ["http://[fe80::1]/a.png", "IPv6 link-local"],
    ["http://[::ffff:127.0.0.1]/a.png", "IPv4-mapped loopback"],
    ["http://[::ffff:a9fe:a9fe]/a.png", "IPv4-mapped link-local in hex"],
    ["http://[64:ff9b::a00:1]/a.png", "NAT64 of 10.0.0.1"],
    ["http://internal.example/a.png", "a name resolving to 10/8"],
    ["http://metadata.example/a.png", "a name resolving to link-local"],
    ["http://split.example/a.png", "a name resolving to one public and one private address"],
    ["http://mapped.example/a.png", "a name resolving to an IPv4-mapped loopback"],
  ];

  for (const [url, label] of refused) {
    it(`refuses ${label} (${url}) with URL_NOT_ALLOWED and sends nothing`, async () => {
      const error = await refusal(url);
      expect(error.failure.code).toBe("URL_NOT_ALLOWED");
      expect(error.failure.data).toMatchObject({ reason: expect.stringMatching(/^(private-address|loopback-name)$/) });
      expect(attempts).toEqual([]);
    });
  }

  for (const url of ["file:///etc/passwd", "ftp://files.example/a.png", "gopher://files.example/", "data:text/plain,hi", "javascript:alert(1)"]) {
    it(`refuses the scheme of ${url} and sends nothing`, async () => {
      const error = await refusal(url);
      expect(error.failure).toMatchObject({ code: "URL_NOT_ALLOWED", data: { reason: "scheme" } });
      expect(attempts).toEqual([]);
    });
  }

  it("names the refused address", async () => {
    const error = await refusal("http://split.example/a.png");
    expect(error.failure.data).toMatchObject({ url: "http://split.example/a.png", reason: "private-address", address: "192.168.1.10" });
  });

  it("refuses a public URL that redirects to a private address after one request, to the public host only", async () => {
    replies.set("http://files.example/a.png", { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });

    const error = await refusal("http://files.example/a.png");

    expect(error.failure).toMatchObject({ code: "URL_NOT_ALLOWED", data: { address: "169.254.169.254" } });
    expect(attempts.map((a) => [a.url.href, a.address])).toEqual([["http://files.example/a.png", PUBLIC]]);
  });

  it("refuses a relative redirect to a name that resolves privately, and a redirect to another scheme", async () => {
    replies.set("http://files.example/a.png", { status: 307, headers: { location: "//internal.example/b.png" } });
    expect((await refusal("http://files.example/a.png")).failure.code).toBe("URL_NOT_ALLOWED");
    expect(attempts).toHaveLength(1);

    attempts = [];
    replies.set("http://files.example/c.png", { status: 301, headers: { location: "file:///etc/passwd" } });
    expect((await refusal("http://files.example/c.png")).failure).toMatchObject({ code: "URL_NOT_ALLOWED", data: { reason: "scheme" } });
    expect(attempts).toHaveLength(1);
  });

  it("stops after five redirects", async () => {
    for (let i = 0; i < 7; i++) replies.set(`http://files.example/${i}`, { status: 302, headers: { location: `/${i + 1}` } });
    const error = await refusal("http://files.example/0");
    expect(error.failure.code).toBe("REMOTE_FETCH_FAILED");
    expect(attempts).toHaveLength(6);
  });

  it("reports a name that does not resolve and a non-2xx answer as REMOTE_FETCH_FAILED", async () => {
    expect((await refusal("http://nowhere.example/a.png")).failure.code).toBe("REMOTE_FETCH_FAILED");
    expect(attempts).toEqual([]);
    expect((await refusal("http://files.example/missing.png")).failure).toMatchObject({ code: "REMOTE_FETCH_FAILED", data: { status: 404 } });
  });
});

describe("fetchRemote fetches public URLs", () => {
  it("connects to the checked address, follows a redirect to another public host, and the bytes store under their sha256", async () => {
    const bytes = Buffer.from("remote artifact bytes ".repeat(100));
    replies.set("https://files.example/start", { status: 302, headers: { location: "http://[2606:2800:21f:cb07:6820:80da:af6b:8b2c]:8080/file.bin?x=1" } });
    replies.set("http://[2606:2800:21f:cb07:6820:80da:af6b:8b2c]:8080/file.bin?x=1", { status: 200, body: bytes, headers: { "content-type": "application/octet-stream" } });

    const fetched = await fetchRemote("https://files.example/start", { resolve, request });
    const stored = await putArtifact(stateDir, fetched.response.body, { declaredBytes: bytes.length });

    expect(attempts.map((a) => [a.url.href, a.address, a.family])).toEqual([
      ["https://files.example/start", PUBLIC, 4],
      ["http://[2606:2800:21f:cb07:6820:80da:af6b:8b2c]:8080/file.bin?x=1", PUBLIC_V6, 6],
    ]);
    expect(stored.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(stored.bytes).toBe(bytes.length);
  });

  it("checks an IP literal without asking the resolver", async () => {
    const asked: string[] = [];
    const checked = await assertPublicUrl(`http://${PUBLIC}/a.png`, {
      resolve: async (host) => {
        asked.push(host);
        return [];
      },
    });
    expect(checked).toMatchObject({ address: PUBLIC, family: 4 });
    expect(asked).toEqual([]);
  });

  it("does not show a URL's userinfo in a refusal", async () => {
    const error = await refusal("http://user:hunter2-secret@10.0.0.1/a.png");
    expect(JSON.stringify(error.failure)).not.toContain("hunter2-secret");
  });
});

describe("defaultRemoteRequest", () => {
  it("connects to the pinned address, not to a lookup of the name, keeps the Host header and forwards nothing of the caller's", async () => {
    const seen: Array<{ host?: string; headers: string[] }> = [];
    const server = createServer((req, res) => {
      seen.push({ host: req.headers.host, headers: Object.keys(req.headers).sort() });
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("pinned");
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    try {
      const { port } = server.address() as AddressInfo;
      // `unresolvable.invalid` has no DNS entry: only the pinned lookup can reach the server.
      const url = new URL(`http://user:secret-password@unresolvable.invalid:${port}/file.txt`);
      const response = await defaultRemoteRequest({ url, address: "127.0.0.1", family: 4, timeoutMs: 5_000 });
      const chunks: Buffer[] = [];
      for await (const chunk of response.body) chunks.push(Buffer.from(chunk));

      expect(response.status).toBe(200);
      expect(Buffer.concat(chunks).toString()).toBe("pinned");
      expect(seen).toEqual([{ host: `unresolvable.invalid:${port}`, headers: ["accept", "connection", "host", "user-agent"] }]);
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});

describe("isBlockedAddress", () => {
  it("allows public addresses and blocks every listed range", () => {
    for (const address of [PUBLIC, "8.8.8.8", "1.1.1.1", PUBLIC_V6, "2001:4860:4860::8888"]) expect(isBlockedAddress(address), address).toBe(false);
    for (const address of ["127.0.0.1", "10.255.0.1", "100.127.255.254", "169.254.1.1", "172.20.0.1", "192.168.255.255", "0.1.2.3", "::", "::1", "fc00::1", "fdff::1", "fe80::abcd", "::ffff:10.0.0.1", "::ffff:c0a8:0101", "ff02::1", "224.0.0.1"]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
  });
  it("blocks the special-purpose IPv4 ranges and the IPv6 tunnels and translations that can carry a private address", () => {
    const blocked = [
      "192.0.0.8", // IETF protocol assignments, 192.0.0.0/24
      "192.0.2.10", // TEST-NET-1
      "198.18.0.1", // benchmarking, 198.18.0.0/15
      "198.19.255.254",
      "198.51.100.7", // TEST-NET-2
      "203.0.113.9", // TEST-NET-3
      "2002:7f00:1::1", // 6to4 of 127.0.0.1
      "2002:0a00:0001::", // 6to4 of 10.0.0.1
      "2002:0808:0808::1", // 6to4 of a public address: the relay route itself is refused
      "2001:0:4136:e378:8000:63bf:3fff:fdd2", // Teredo
      "2001::1",
      "64:ff9b:1::a00:1", // local-use NAT64, 64:ff9b:1::/48
      "64:ff9b:1:ffff::1",
      "2001:db8::1", // documentation
      "100::1", // discard-only, 100::/64
    ];
    for (const address of blocked) expect(isBlockedAddress(address), address).toBe(true);
    for (const address of ["198.20.0.1", "198.17.255.255", "192.0.3.1", "203.0.114.1", "2001:4860:4860::8888", "2001:200::1", "2003::1"]) {
      expect(isBlockedAddress(address), address).toBe(false);
    }
  });
});
