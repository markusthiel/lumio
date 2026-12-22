/**
 * Lumio API — which requests share one rate limit.
 *
 * IPv4: the address. IPv6: its /64, because a single connection usually gets a
 * whole /64 and could otherwise use a fresh address for every request.
 */
import { isIPv6 } from "node:net";

export function rateLimitKey(ip: string): string {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (dotted) return dotted[1];
  if (!isIPv6(ip)) return ip;

  const [head, tail] = ip.split("%")[0].split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(":") : [];
    // A dotted IPv4 ending stands for two groups.
    const restLength = rest.length + (tail.includes(".") ? 1 : 0);
    const zeros = Math.max(0, 8 - groups.length - restLength);
    groups.push(...Array<string>(zeros).fill("0"), ...rest);
  }
  const parts = groups.map((g) => parseInt(g, 16));
  // An IPv4 address in IPv6 notation (::ffff:0:0/96), written in hexadecimal.
  if (parts.length === 8 && parts[5] === 0xffff && parts.slice(0, 5).every((n) => n === 0)) {
    return [parts[6] >> 8, parts[6] & 255, parts[7] >> 8, parts[7] & 255].join(".");
  }
  return `${parts.slice(0, 4).map((n) => n.toString(16)).join(":")}::/64`;
}
