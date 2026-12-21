/**
 * Hosts that belong to the instance itself and must never be claimed by a
 * tenant as its custom domain.
 *
 * The tenant resolver (plugins/auth.ts) matches the request Host against
 * tenants.customDomain before it maps <slug>.<base> to a tenant. A tenant
 * that stores the base domain, a host under it (another tenant's
 * subdomain, studio., api., ...) or the PUBLIC_URL host as its custom
 * domain would therefore take over requests for that host.
 */

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

function hostOfUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return normalizeHost(new URL(url).hostname);
  } catch {
    return null;
  }
}

/**
 * True if `host` equals the instance base domain, lies under it, or equals
 * the host of PUBLIC_URL. Comparison is case-insensitive and ignores a
 * trailing dot. Without a base domain only the PUBLIC_URL check applies.
 */
export function isReservedInstanceHost(
  host: string,
  opts: { baseDomain?: string | null; publicUrl?: string | null },
): boolean {
  const h = normalizeHost(host);
  if (!h) return false;

  const base = opts.baseDomain ? normalizeHost(opts.baseDomain) : "";
  if (base && (h === base || h.endsWith("." + base))) return true;

  const publicHost = hostOfUrl(opts.publicUrl ?? undefined);
  return !!publicHost && h === publicHost;
}
