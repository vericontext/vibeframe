/**
 * The SSRF guard for remote artifact URLs.
 *
 * A URL the execution API is asked to fetch must be `http:` or `https:`,
 * and every address its host resolves to must be public: loopback,
 * link-local, private, carrier-grade NAT, unique-local, unspecified,
 * multicast, reserved, benchmarking, documentation and IETF protocol
 * addresses are refused with `URL_NOT_ALLOWED`, as are IPv6 forms that
 * embed one of those IPv4 addresses (IPv4-mapped, IPv4-compatible,
 * well-known NAT64). The IPv6 tunnels and translations that reach an IPv4
 * address through a relay the guard cannot see past (6to4 `2002::/16`,
 * Teredo `2001::/32`, local-use NAT64 `64:ff9b:1::/48`) are refused whole,
 * whatever address they carry. The URL is parsed with WHATWG `URL`, which
 * already turns decimal, hex and octal IPv4 forms into dotted quads, and
 * the host is resolved once, through an injectable resolver; an IP literal
 * is not resolved at all.
 *
 * The connection then goes to the address that was checked, not to a
 * second lookup of the name: `node:http`/`node:https` get a `lookup` pinned
 * to it, while the `Host` header and the TLS server name stay the URL's
 * host. Redirects are followed by hand, at most `maxRedirects`, and each
 * hop is checked from the start. Nothing of the caller's is forwarded: no
 * credentials (userinfo in the URL included), no headers, no cookies.
 *
 * The `request` function is injectable, so tests record every connection
 * the guard attempts without touching a network.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

import { httpApiError, type StructuredError } from "../commands/output.js";

/** One address a host resolves to. */
export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Resolve a host name to every address it has. */
export type HostResolver = (host: string) => Promise<ResolvedAddress[]>;

/** One connection the guard makes: the URL, and the checked address to connect to. */
export interface RemoteRequestInput {
  url: URL;
  address: string;
  family: 4 | 6;
  timeoutMs: number;
}

export interface RemoteResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: AsyncIterable<Uint8Array>;
  /** Stop reading the body and release the connection. */
  discard(): void;
}

/** Open one GET request to `input.address` for `input.url`. */
export type RemoteRequest = (input: RemoteRequestInput) => Promise<RemoteResponse>;

export interface GuardOptions {
  resolve?: HostResolver;
}

export interface FetchRemoteOptions extends GuardOptions {
  request?: RemoteRequest;
  /** Default 5. */
  maxRedirects?: number;
  /** Idle time on the connection before it is dropped. Default 30 s. */
  timeoutMs?: number;
}

/** A refused or failed remote fetch; `failure` is `URL_NOT_ALLOWED` or `REMOTE_FETCH_FAILED`. */
export class RemoteFetchError extends Error {
  constructor(readonly failure: StructuredError) {
    super(failure.error);
    this.name = "RemoteFetchError";
  }
}

export const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 30_000;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  BLOCKED.addSubnet(network, prefix, "ipv4");
}
BLOCKED.addAddress("::", "ipv6");
BLOCKED.addAddress("::1", "ipv6");
BLOCKED.addSubnet("64:ff9b:1::", 48, "ipv6");
BLOCKED.addSubnet("100::", 64, "ipv6");
BLOCKED.addSubnet("2001::", 32, "ipv6");
BLOCKED.addSubnet("2001:db8::", 32, "ipv6");
BLOCKED.addSubnet("2002::", 16, "ipv6");
BLOCKED.addSubnet("fc00::", 7, "ipv6");
BLOCKED.addSubnet("fe80::", 10, "ipv6");
BLOCKED.addSubnet("ff00::", 8, "ipv6");

/** The 16 bytes of an IPv6 address (already validated by `isIP`), or undefined. */
function ipv6Bytes(address: string): number[] | undefined {
  let text = address.split("%")[0].toLowerCase();
  const tail: number[] = [];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    tail.push(...dotted[1].split(".").map(Number));
    text = text.slice(0, -dotted[1].length) + "0:0";
  }
  const [head, rest] = text.includes("::") ? text.split("::") : [text, undefined];
  const groups = (part: string | undefined) => (part ? part.split(":").filter((g) => g.length > 0) : []);
  const left = groups(head);
  const right = groups(rest);
  const fill = rest === undefined ? 0 : 8 - left.length - right.length;
  const all = [...left, ...Array.from({ length: fill }, () => "0"), ...right];
  if (all.length !== 8) return undefined;
  const bytes = all.flatMap((group) => {
    const value = parseInt(group, 16);
    return [value >> 8, value & 0xff];
  });
  if (tail.length === 4) bytes.splice(12, 4, ...tail);
  return bytes;
}

/** The IPv4 address an IPv6 address embeds (mapped `::ffff:0:0/96`, compatible `::/96`, NAT64 `64:ff9b::/96`), if any. */
function embeddedIpv4(address: string): string | undefined {
  const bytes = ipv6Bytes(address);
  if (!bytes) return undefined;
  const zeros = (from: number, to: number) => bytes.slice(from, to).every((b) => b === 0);
  const mapped = zeros(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff;
  const compatible = zeros(0, 12);
  const nat64 = bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zeros(4, 12);
  return mapped || compatible || nat64 ? bytes.slice(12).join(".") : undefined;
}

/** True when `address` (an IP literal) is not a public address. */
export function isBlockedAddress(address: string): boolean {
  const bare = address.replace(/^\[(.*)\]$/, "$1").split("%")[0];
  const family = isIP(bare);
  if (family === 4) return BLOCKED.check(bare, "ipv4");
  if (family !== 6) return true;
  if (BLOCKED.check(bare, "ipv6")) return true;
  const v4 = embeddedIpv4(bare);
  return v4 !== undefined && BLOCKED.check(v4, "ipv4");
}

/** The URL as it may be shown: no userinfo. */
function shown(url: URL): string {
  if (!url.username && !url.password) return url.href;
  const copy = new URL(url.href);
  copy.username = "";
  copy.password = "";
  return copy.href;
}

function notAllowed(url: string, reason: string, message: string, address?: string): RemoteFetchError {
  return new RemoteFetchError(
    httpApiError(
      "URL_NOT_ALLOWED",
      `${message}; no request was sent.`,
      "Remote artifacts must be http or https URLs on public addresses. Upload a local file with POST /v1/artifacts instead.",
      { url, reason, ...(address !== undefined ? { address } : {}) },
    ),
  );
}

function fetchFailed(url: string, message: string, data: Record<string, unknown> = {}): RemoteFetchError {
  return new RemoteFetchError(httpApiError("REMOTE_FETCH_FAILED", message, "Check that the URL serves the file, then try again.", { url, ...data }));
}

export const defaultResolver: HostResolver = async (host) => {
  const found = await dnsLookup(host, { all: true, verbatim: true });
  return found.map((entry) => ({ address: entry.address, family: entry.family === 6 ? 6 : 4 }));
};

/** A URL the guard allows, with the one address to connect to. */
export interface CheckedUrl {
  url: URL;
  address: string;
  family: 4 | 6;
}

/**
 * Check `url` and resolve its host once. Throws `RemoteFetchError`:
 * `URL_NOT_ALLOWED` for a refused scheme, host or address, and
 * `REMOTE_FETCH_FAILED` when the name does not resolve.
 */
export async function assertPublicUrl(url: string, options: GuardOptions = {}): Promise<CheckedUrl> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw notAllowed(url, "invalid-url", "The URL cannot be parsed");
  }
  const href = shown(parsed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw notAllowed(href, "scheme", `The scheme ${parsed.protocol} is not allowed (only http and https)`);
  }
  const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
  if (host.length === 0) throw notAllowed(href, "invalid-url", "The URL has no host");
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name === "localhost" || name.endsWith(".localhost")) throw notAllowed(href, "loopback-name", `The host ${host} is a loopback name`);

  let addresses: ResolvedAddress[];
  const literal = isIP(host);
  if (literal !== 0) {
    addresses = [{ address: host, family: literal === 6 ? 6 : 4 }];
  } else {
    try {
      addresses = await (options.resolve ?? defaultResolver)(host);
    } catch (error) {
      throw fetchFailed(href, `The host ${host} did not resolve: ${error instanceof Error ? error.message : String(error)}.`, { host });
    }
    if (addresses.length === 0) throw fetchFailed(href, `The host ${host} resolved to no address.`, { host });
  }
  for (const { address } of addresses) {
    if (isBlockedAddress(address)) {
      throw notAllowed(href, "private-address", `The host ${host} resolves to ${address}, which is not a public address`, address);
    }
  }
  const [first] = addresses;
  return { url: parsed, address: first.address, family: first.family };
}

/** The real connection: `node:http(s)` with the lookup pinned to the checked address, nothing of the caller's sent. */
export const defaultRemoteRequest: RemoteRequest = ({ url, address, family, timeoutMs }) =>
  new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
    const lookup = ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
      if (options.all) callback(null, [{ address, family }]);
      else callback(null, address, family);
    }) as unknown as LookupFunction;
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send({
      protocol: url.protocol,
      hostname: host,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers: { Host: url.host, Accept: "*/*", "User-Agent": "vibeframe-runtime" },
      lookup,
      agent: false,
      ...(url.protocol === "https:" && isIP(host) === 0 ? { servername: host } : {}),
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`no data for ${timeoutMs} ms`)));
    req.once("error", reject);
    req.once("response", (res) => {
      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: res,
        discard: () => {
          res.resume();
          req.destroy();
        },
      });
    });
    req.end();
  });

/** The final response of a guarded fetch, and the URL it came from. */
export interface FetchedRemote {
  url: URL;
  response: RemoteResponse;
}

/**
 * GET `url` through the guard, following redirects (each hop checked from
 * the start). Resolves with a 2xx response whose body the caller reads;
 * throws `RemoteFetchError` for a refused URL, a network failure, too many
 * redirects, or any other status.
 */
export async function fetchRemote(url: string, options: FetchRemoteOptions = {}): Promise<FetchedRemote> {
  const request = options.request ?? defaultRemoteRequest;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let current = url;
  for (let hop = 0; ; hop++) {
    const checked = await assertPublicUrl(current, options);
    const href = shown(checked.url);
    let response: RemoteResponse;
    try {
      response = await request({ url: checked.url, address: checked.address, family: checked.family, timeoutMs });
    } catch (error) {
      throw fetchFailed(href, `Fetching ${href} failed: ${error instanceof Error ? error.message : String(error)}.`);
    }
    if (REDIRECT_STATUS.has(response.status)) {
      const location = response.headers.location;
      response.discard();
      if (!location) throw fetchFailed(href, `${href} answered ${response.status} with no Location.`, { status: response.status });
      if (hop >= maxRedirects) throw fetchFailed(href, `${url} redirected more than ${maxRedirects} times.`, { maxRedirects });
      try {
        current = new URL(location, checked.url).href;
      } catch {
        throw fetchFailed(href, `${href} redirected to an invalid location.`, { status: response.status });
      }
      continue;
    }
    if (response.status < 200 || response.status > 299) {
      response.discard();
      throw fetchFailed(href, `${href} answered ${response.status}.`, { status: response.status });
    }
    return { url: checked.url, response };
  }
}
