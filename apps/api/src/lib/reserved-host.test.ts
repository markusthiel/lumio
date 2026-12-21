import { describe, expect, it } from "vitest";

import { isReservedInstanceHost } from "./reserved-host.js";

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
