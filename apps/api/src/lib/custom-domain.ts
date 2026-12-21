/**
 * Writing a tenant's customDomain: shared by the studio settings route and
 * the super-admin create/update routes.
 *
 * A value is only checked when it actually changes (case-insensitively), so
 * a stored legacy value never blocks saving other fields. A new value must
 * be a host name and must not collide with a host that already means
 * something else (see lib/reserved-host.ts and the tenant resolver):
 *  - platform hosts (base, PUBLIC_URL host, studio./api./... under the base)
 *    are refused for everyone;
 *  - any other host under the base or the PUBLIC_URL host only by a super
 *    admin (studio settings refuse them);
 *  - <slug>.<base> of another existing tenant, and a domain another tenant
 *    already holds in any case, answer 409.
 */
import { Prisma } from "@prisma/client";

import { config } from "../config.js";
import { prisma } from "../db.js";
import {
  isPlatformHost,
  isReservedInstanceHost,
  normalizeHost,
  subdomainLabel,
} from "./reserved-host.js";

// RFC 1035 + dot — sehr permissiv, weil Punycode etc. erlaubt sein soll
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export interface CustomDomainError {
  status: 400 | 409;
  body: { error: string; message: string };
}

export const DOMAIN_RESERVED_ERROR: CustomDomainError = {
  status: 400,
  body: {
    error: "domain_reserved",
    message:
      "Diese Domain gehört zur Instanz selbst und kann nicht als eigene Domain eingetragen werden.",
  },
};

export const DOMAIN_TAKEN_ERROR: CustomDomainError = {
  status: 409,
  body: { error: "domain_taken", message: "Diese Domain ist bereits vergeben." },
};

const INVALID_DOMAIN_ERROR: CustomDomainError = {
  status: 400,
  body: { error: "invalid_custom_domain", message: "Ungültiger Domainname." },
};

/**
 * What a request does to the stored custom domain. `undefined` input means
 * the field was not sent; null or an empty string clears it. A value equal
 * to the stored one (ignoring case, whitespace and a trailing dot) is no
 * change. If only the stored spelling differs (a mixed-case row from before
 * values were lowercased), `normalizeOnly` asks to store the normalised form
 * without checking it again: the resolver matches the lowercased host
 * exactly, so the mixed-case row would never resolve. Callers skip that
 * rewrite while another tenant holds the normalised form (see
 * findCustomDomainOwner), so it never blocks a save.
 */
export function customDomainChange(
  input: string | null | undefined,
  current: string | null | undefined,
):
  | { changed: false }
  | { changed: true; value: string | null; normalizeOnly: boolean } {
  if (input === undefined) return { changed: false };
  const value = input === null ? null : normalizeHost(input) || null;
  const stored = current ? normalizeHost(current) || null : null;
  if (value !== stored) return { changed: true, value, normalizeOnly: false };
  if (value !== null && current !== value) return { changed: true, value, normalizeOnly: true };
  return { changed: false };
}

/**
 * Checks a new, non-empty custom domain (already normalised by
 * customDomainChange). Returns the error to send, or null if it may be
 * stored for `tenantId` (omit it when the tenant does not exist yet).
 */
export async function validateNewCustomDomain(
  domain: string,
  opts: { tenantId?: string; superAdmin: boolean },
): Promise<CustomDomainError | null> {
  if (domain.length > 253 || !HOST_RE.test(domain)) return INVALID_DOMAIN_ERROR;

  const block = await customDomainBlock(domain);
  if (block?.kind === "platform") return DOMAIN_RESERVED_ERROR;
  if (
    !opts.superAdmin &&
    isReservedInstanceHost(domain, {
      baseDomain: config.LUMIO_DOMAIN_BASE,
      publicUrl: config.PUBLIC_URL,
    })
  ) {
    return DOMAIN_RESERVED_ERROR;
  }
  // <slug>.<base> of another tenant: the resolver gives that host to the
  // slug owner, so the value could never work.
  if (block?.kind === "slug" && block.owner.id !== opts.tenantId) {
    return DOMAIN_TAKEN_ERROR;
  }

  if (await findCustomDomainOwner(domain, opts.tenantId)) return DOMAIN_TAKEN_ERROR;
  return null;
}

/**
 * Why `host` can never be served through a tenant's custom domain, or null
 * if it can. One rule for the tenant resolver, /internal/tls-ask and
 * tenantPublicOrigin, so routing, certificates and links cannot drift:
 *  - "platform": the base domain, the PUBLIC_URL host or a platform
 *    subdomain (studio./api./...);
 *  - "slug": <label>.<base> while a tenant with slug <label> exists (any
 *    status); that host belongs to the slug owner.
 */
export async function customDomainBlock(
  host: string,
): Promise<
  | { kind: "platform" }
  | { kind: "slug"; owner: { id: string; slug: string; status: string } }
  | null
> {
  const base = config.LUMIO_DOMAIN_BASE;
  if (isPlatformHost(host, { baseDomain: base, publicUrl: config.PUBLIC_URL })) {
    return { kind: "platform" };
  }
  const label = subdomainLabel(host, base);
  if (!label) return null;
  const owner = await prisma.tenant.findUnique({
    where: { slug: label },
    select: { id: true, slug: true, status: true },
  });
  return owner ? { kind: "slug", owner } : null;
}

/**
 * True if <slug>.<base> already means something else, so no tenant may get
 * that slug. Every path that creates a tenant or changes its slug refuses
 * such a slug with slug_taken:
 *  - another tenant's custom domain (any case): the resolver gives
 *    <slug>.<base> to the slug owner, so the new slug would silently take
 *    that host (for example the documented mueller.<base> of tenant
 *    "studio-mueller");
 *  - a platform host, e.g. PUBLIC_URL=https://portal.<base> and slug
 *    "portal": the tenant would be unreachable under its subdomain and its
 *    links would point at the central host.
 * False without a base domain.
 */
export async function slugHostTaken(
  slug: string,
  excludeTenantId?: string,
): Promise<boolean> {
  const base = config.LUMIO_DOMAIN_BASE ? normalizeHost(config.LUMIO_DOMAIN_BASE) : "";
  if (!base) return false;
  const host = `${slug}.${base}`;
  if (isPlatformHost(host, { baseDomain: base, publicUrl: config.PUBLIC_URL })) return true;
  return (await findCustomDomainOwner(host, excludeTenantId)) !== null;
}

/** Id of another tenant that holds `domain` (any case), or null. */
export async function findCustomDomainOwner(
  domain: string,
  excludeTenantId?: string,
): Promise<string | null> {
  const row = await prisma.tenant.findFirst({
    where: {
      customDomain: { equals: domain, mode: "insensitive" },
      ...(excludeTenantId ? { id: { not: excludeTenantId } } : {}),
    },
    select: { id: true },
  });
  return row?.id ?? null;
}

/**
 * Maps a unique violation on tenants (two requests racing past the checks)
 * to the 409 the checks would have given; null for any other error.
 */
export function tenantUniqueConflict(
  err: unknown,
): { status: 409; body: { error: string; message?: string } } | null {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") {
    return null;
  }
  const target = JSON.stringify(err.meta?.target ?? "");
  if (/custom_?domain/i.test(target)) {
    return { status: 409, body: DOMAIN_TAKEN_ERROR.body };
  }
  if (/slug/i.test(target)) {
    return {
      status: 409,
      body: { error: "slug_taken", message: "Dieser Studio-Name ist bereits vergeben." },
    };
  }
  return null;
}
