/**
 * Lumio API — which proxies the API trusts for the client address (#86).
 *
 * The API reads the visitor's address, protocol and host from the
 * X-Forwarded-* headers that the proxy in front of it sets. Per-IP rate
 * limits, the audit log, secure cookies and host detection depend on that.
 *
 * LUMIO_API_TRUST_PROXY, default "true" (trust every hop, as Lumio always
 * did). Other values, handed to Fastify's trustProxy:
 *   "false"                  trust no proxy (API reachable without one)
 *   "1", "2", …              trust that many hops from the API outwards
 *   "172.16.0.0/12,10.0.0.5" trust only these addresses or ranges
 *
 * An invalid value stops the API at start-up instead of silently trusting
 * more or less than intended.
 */
import { isIP } from "node:net";

export type TrustProxy = boolean | number | string;

function isAddressOrRange(entry: string): boolean {
  const [addr, prefix, ...rest] = entry.split("/");
  if (rest.length > 0 || !addr) return false;
  const family = isIP(addr);
  if (family === 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  const bits = Number(prefix);
  return family === 4 ? bits <= 32 : bits <= 128;
}

export function parseTrustProxy(raw: string | undefined): TrustProxy {
  const value = (raw ?? "").trim();
  if (value === "" || value.toLowerCase() === "true") return true;
  if (value.toLowerCase() === "false") return false;
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    if (hops < 1 || hops > 10) {
      throw new Error(`LUMIO_API_TRUST_PROXY: hop count must be 1–10, got "${value}"`);
    }
    return hops;
  }
  const entries = value
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
  const invalid = entries.filter((e) => !isAddressOrRange(e));
  if (entries.length === 0 || invalid.length > 0) {
    throw new Error(
      `LUMIO_API_TRUST_PROXY: expected true, false, a hop count or IP addresses/ranges, got "${invalid.join(", ") || value}"`
    );
  }
  return entries.join(",");
}
