import { describe, expect, it } from "vitest";

import {
  isPlatformHost,
  isReservedInstanceHost,
  PLATFORM_SUBDOMAINS,
  subdomainLabel,
} from "./reserved-host.js";

/**
 * A tenant must not be able to claim the instance's own hosts as its
 * custom domain: the base domain, any <x>.<base> (other tenants'
 * subdomains, studio., api., ...) and the PUBLIC_URL host. Otherwise the
 * custom-domain step of the tenant resolver would route those hosts to
 * the claiming tenant.
 */
const opts = { baseDomain: "lumio.example", publicUrl: "https://app.photo-host.de" };

describe("isReservedInstanceHost", () => {
  it("rejects the base domain itself", () => {
    expect(isReservedInstanceHost("lumio.example", opts)).toBe(true);
  });

  it("rejects subdomains of the base domain", () => {
    expect(isReservedInstanceHost("victim.lumio.example", opts)).toBe(true);
    expect(isReservedInstanceHost("studio.lumio.example", opts)).toBe(true);
    expect(isReservedInstanceHost("a.b.lumio.example", opts)).toBe(true);
  });

  it("compares case-insensitively", () => {
    expect(isReservedInstanceHost("Victim.LUMIO.Example", opts)).toBe(true);
    expect(
      isReservedInstanceHost("victim.lumio.example", { baseDomain: "Lumio.Example" }),
    ).toBe(true);
  });

  it("ignores a trailing dot", () => {
    expect(isReservedInstanceHost("victim.lumio.example.", opts)).toBe(true);
    expect(isReservedInstanceHost("lumio.example.", opts)).toBe(true);
    expect(
      isReservedInstanceHost("victim.lumio.example", { baseDomain: "lumio.example." }),
    ).toBe(true);
  });

  it("does not match domains that merely contain the base as a substring", () => {
    expect(isReservedInstanceHost("evil-lumio.example", opts)).toBe(false);
    expect(isReservedInstanceHost("notlumio.example", opts)).toBe(false);
    expect(isReservedInstanceHost("lumio.example.evil.com", opts)).toBe(false);
  });

  it("allows unrelated domains", () => {
    expect(isReservedInstanceHost("studio-mueller.de", opts)).toBe(false);
    expect(isReservedInstanceHost("fotos.studio-mueller.de", opts)).toBe(false);
  });

  it("rejects the PUBLIC_URL host", () => {
    expect(isReservedInstanceHost("app.photo-host.de", opts)).toBe(true);
    expect(isReservedInstanceHost("APP.photo-host.de", opts)).toBe(true);
    expect(
      isReservedInstanceHost("app.photo-host.de", {
        publicUrl: "https://app.photo-host.de:8443/studio",
      }),
    ).toBe(true);
    // Only the exact host, not its parent or siblings.
    expect(isReservedInstanceHost("photo-host.de", opts)).toBe(false);
  });

  it("applies only the PUBLIC_URL check when no base domain is configured", () => {
    const single = { baseDomain: undefined, publicUrl: "https://fotos.example.org" };
    expect(isReservedInstanceHost("fotos.example.org", single)).toBe(true);
    expect(isReservedInstanceHost("studio-mueller.de", single)).toBe(false);
    expect(isReservedInstanceHost("x.fotos.example.org", single)).toBe(false);
    expect(isReservedInstanceHost("studio-mueller.de", { baseDomain: "" })).toBe(false);
  });

  it("tolerates an unparsable PUBLIC_URL", () => {
    expect(
      isReservedInstanceHost("studio-mueller.de", { publicUrl: "not a url" }),
    ).toBe(false);
  });
});

/**
 * Platform hosts may never be served through a custom domain, whoever
 * stored it (tenant or super admin): the base domain, the PUBLIC_URL host
 * and the reserved platform subdomains (studio., api., ...). Other hosts
 * under the base, such as mueller.<base>, are not platform hosts: a super
 * admin may give one to a tenant as its custom domain (docs/MULTI_TENANT.md).
 */
describe("isPlatformHost", () => {
  it("matches the base domain and the PUBLIC_URL host", () => {
    expect(isPlatformHost("lumio.example", opts)).toBe(true);
    expect(isPlatformHost("Lumio.Example.", opts)).toBe(true);
    expect(isPlatformHost("app.photo-host.de", opts)).toBe(true);
  });

  it.each(PLATFORM_SUBDOMAINS)("matches the reserved subdomain %s.<base>", (label) => {
    expect(isPlatformHost(`${label}.lumio.example`, opts)).toBe(true);
    expect(isPlatformHost(`${label.toUpperCase()}.Lumio.Example`, opts)).toBe(true);
  });

  it("does not match other hosts under the base", () => {
    expect(isPlatformHost("mueller.lumio.example", opts)).toBe(false);
    expect(isPlatformHost("fotos.mueller.lumio.example", opts)).toBe(false);
    expect(isPlatformHost("studio.mueller.lumio.example", opts)).toBe(false);
  });

  it("does not match external domains", () => {
    expect(isPlatformHost("studio-mueller.de", opts)).toBe(false);
    expect(isPlatformHost("studio.photo-host.de", opts)).toBe(false);
  });

  it("without a base domain only the PUBLIC_URL host counts", () => {
    const single = { baseDomain: undefined, publicUrl: "https://fotos.example.org" };
    expect(isPlatformHost("fotos.example.org", single)).toBe(true);
    expect(isPlatformHost("studio.lumio.example", single)).toBe(false);
    expect(isPlatformHost("lumio.example", single)).toBe(false);
  });
});

describe("subdomainLabel", () => {
  it("returns the label of a host directly under the base", () => {
    expect(subdomainLabel("mueller.lumio.example", "lumio.example")).toBe("mueller");
    expect(subdomainLabel("Mueller.Lumio.Example.", "lumio.example")).toBe("mueller");
    expect(subdomainLabel("mueller.lumio.example", "Lumio.Example.")).toBe("mueller");
  });

  it("returns null for the base itself, deeper hosts and other domains", () => {
    expect(subdomainLabel("lumio.example", "lumio.example")).toBeNull();
    expect(subdomainLabel("a.b.lumio.example", "lumio.example")).toBeNull();
    expect(subdomainLabel("evil-lumio.example", "lumio.example")).toBeNull();
    expect(subdomainLabel("mueller.lumio.example", undefined)).toBeNull();
    expect(subdomainLabel("mueller.lumio.example", "")).toBeNull();
  });
});
