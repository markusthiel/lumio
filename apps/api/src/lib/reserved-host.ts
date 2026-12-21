/**
 * Host rules for tenants' custom domains.
 *
 * The tenant resolver (plugins/auth.ts) serves a host through a tenant's
 * custom domain only if the host does not already mean something else:
 * platform hosts (isPlatformHost) never, and <label>.<base> only while no
 * tenant has the slug <label>.
 *
 * On top of that, a tenant may not set any host under the base domain or
 * the PUBLIC_URL host itself (isReservedInstanceHost, studio settings);
 * only a super admin may give a tenant a host under the base.
 */

/**
 * Subdomains of the base domain that are platform hosts, never a tenant:
 * www (apex alias), studio (central login host), api, admin, app. The
 * tenant resolver does not map them to a slug, and tenant slugs cannot
 * take them (super-tenants, services/slugs).
 */
export const PLATFORM_SUBDOMAINS: readonly string[] = ["www", "studio", "api", "admin", "app"];

/** Lowercase, trimmed, without a trailing dot. */
export function normalizeHost(host: string): string {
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
 * the host of PUBLIC_URL: the hosts a tenant may not set itself. Comparison is case-insensitive and ignores a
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

/**
 * True if `host` is a platform host that must never be served through a
 * tenant's custom domain, whoever stored it: the base domain itself, a
 * reserved platform subdomain (PLATFORM_SUBDOMAINS) or the PUBLIC_URL host.
 * Other hosts under the base (mueller.<base>) are not platform hosts; a
 * super admin may give one to a tenant as its custom domain.
 */
export function isPlatformHost(
  host: string,
  opts: { baseDomain?: string | null; publicUrl?: string | null },
): boolean {
  const h = normalizeHost(host);
  if (!h) return false;

  const base = opts.baseDomain ? normalizeHost(opts.baseDomain) : "";
  if (base) {
    if (h === base) return true;
    const label = subdomainLabel(h, base);
    if (label && PLATFORM_SUBDOMAINS.includes(label)) return true;
  }

  const publicHost = hostOfUrl(opts.publicUrl ?? undefined);
  return !!publicHost && h === publicHost;
}

/**
 * The label of a host directly under the base domain ("mueller" for
 * mueller.<base>), or null for the base itself, deeper hosts (a.b.<base>)
 * and hosts outside the base. This is the label the tenant resolver maps
 * to a tenant slug.
 */
export function subdomainLabel(
  host: string,
  baseDomain: string | null | undefined,
): string | null {
  const base = baseDomain ? normalizeHost(baseDomain) : "";
  if (!base) return null;
  const h = normalizeHost(host);
  if (!h.endsWith("." + base)) return null;
  const label = h.slice(0, -(base.length + 1));
  return label && !label.includes(".") ? label : null;
}
