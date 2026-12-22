/**
 * Lumio API — SSRF guard for outgoing requests to addresses a studio enters
 * (webhooks, the check of a custom domain).
 *
 * Without it a studio owner could make the server send requests to internal
 * targets: cloud metadata, the private network with Redis and Postgres,
 * Docker service names, a VPN the server is part of.
 *
 *   1) https only.
 *   2) Every address the host resolves to must be globally routable.
 *   3) The connection goes to exactly the addresses that were checked. There
 *      is no second lookup that could answer differently (DNS rebinding).
 *      Host header and TLS server name still come from the URL.
 *   4) Redirects are not followed.
 *
 * The worker applies the same rule, see apps/worker/net_guard.py. Both are
 * tested against apps/worker/tests/fixtures/outbound_addresses.json.
 */
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

/** The URL is not https, or its host has no or not only public addresses. */
export class BlockedTargetError extends Error {
  constructor() {
    // One text for every reason: telling "unknown host" from "internal
    // host" would reveal which internal names exist.
    super("target is not a public https address");
    this.name = "BlockedTargetError";
  }
}

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // shared address space: CGNAT, Tailscale, Alibaba metadata
  ["127.0.0.0", 8], // loopback
  ["168.63.129.16", 32], // Azure platform services, despite the public range
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments, Oracle metadata
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  blocked.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["2001::", 23], // IETF protocol assignments, Teredo
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, embeds an IPv4 address
  ["3fff::", 20], // documentation
] as const) {
  blocked.addSubnet(net, prefix, "ipv6");
}
// Only this range is handed out for global unicast. Everything outside it is
// blocked: loopback, NAT64, unique local, link-local, multicast, ...
const globalUnicast = new BlockList();
globalUnicast.addSubnet("2000::", 3, "ipv6");

/** True if an outgoing request must not reach this address (v4 or v6). */
export function isBlockedIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return blocked.check(ip, "ipv4");
  if (kind !== 6 || ip.includes("%")) return true;

  // IPv4-mapped, in any notation: the URL parser writes it as ::ffff:hhhh:hhhh.
  const mapped = new URL(`http://[${ip}]`).hostname.match(
    /^\[::ffff:([0-9a-f]+):([0-9a-f]+)\]$/
  );
  if (mapped) {
    const [hi, lo] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
    return blocked.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, "ipv4");
  }
  return !globalUnicast.check(ip, "ipv6") || blocked.check(ip, "ipv6");
}

interface TargetOptions {
  /** An address that is accepted although it is not public. */
  alsoAllow?: string;
}

/**
 * Checks the URL and returns the addresses a connection may use. Throws
 * BlockedTargetError if one of the host's addresses is not public, because a
 * host could mix a public and an internal one.
 */
export async function resolvePublicHttpsUrl(
  rawUrl: string,
  { alsoAllow }: TargetOptions = {}
): Promise<{ url: URL; addresses: LookupAddress[] }> {
  if (!URL.canParse(rawUrl)) throw new BlockedTargetError();
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new BlockedTargetError();
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new BlockedTargetError();
  }

  const literal = isIP(host);
  const addresses = literal
    ? [{ address: host, family: literal }]
    : await lookup(host, { all: true }).catch(() => []);
  if (
    addresses.length === 0 ||
    addresses.some((a) => a.address !== alsoAllow && isBlockedIp(a.address))
  ) {
    throw new BlockedTargetError();
  }
  return { url, addresses };
}

/**
 * Sends a request to a public https target and returns the HTTP status. The
 * response body is discarded, a redirect is returned like any other status.
 */
export async function requestPublicHttps(
  rawUrl: string,
  options: TargetOptions & {
    method: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs: number;
  }
): Promise<number> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  const { url, addresses } = await resolvePublicHttpsUrl(rawUrl, options);

  // Replaces Node's own lookup. For an IP literal Node does not call it and
  // connects to the literal, which is the address checked above.
  const checkedAddresses: LookupFunction = (_host, opts, callback) => {
    if (opts.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  };

  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: options.method,
        headers: options.headers,
        lookup: checkedAddresses,
        // No connection pool: a reused connection could belong to an address
        // from an earlier check.
        agent: false,
        signal,
      },
      (res) => {
        res.destroy();
        resolve(res.statusCode ?? 0);
      }
    );
    req.on("error", reject);
    req.end(options.body);
  });
}
