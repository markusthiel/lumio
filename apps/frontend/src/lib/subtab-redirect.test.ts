import { describe, expect, it } from "vitest";
import { subTabRedirect } from "./subtab-redirect";

const admin = ["owner", "admin"] as const;
const tabs = [
  { href: "/studio/settings" },
  { href: "/studio/team", rolesAllowed: [...admin] },
  { href: "/studio/webhooks", rolesAllowed: [...admin] },
  { href: "/studio/exports" },
];

describe("subTabRedirect", () => {
  it("sends a member from a restricted tab to the first tab they may see", () => {
    expect(subTabRedirect(tabs, "/studio/webhooks", "member")).toBe("/studio/settings");
  });

  it("also covers sub-paths of a restricted tab", () => {
    expect(subTabRedirect(tabs, "/studio/team/invite", "member")).toBe("/studio/settings");
  });

  it("leaves allowed roles where they are", () => {
    expect(subTabRedirect(tabs, "/studio/webhooks", "admin")).toBeNull();
    expect(subTabRedirect(tabs, "/studio/webhooks", "owner")).toBeNull();
  });

  it("does nothing on an unrestricted tab", () => {
    expect(subTabRedirect(tabs, "/studio/exports", "member")).toBeNull();
  });

  it("does nothing while the role is still unknown", () => {
    expect(subTabRedirect(tabs, "/studio/webhooks", null)).toBeNull();
  });

  it("does not treat a longer path segment as the same tab", () => {
    expect(subTabRedirect(tabs, "/studio/teammates", "member")).toBeNull();
  });

  it("returns null when no tab of the group is open to the role", () => {
    const onlyAdmin = [{ href: "/studio/team", rolesAllowed: [...admin] }];
    expect(subTabRedirect(onlyAdmin, "/studio/team", "member")).toBeNull();
  });

  it("skips fallback tabs that depend on a feature flag or on SaaS", () => {
    const gated = [
      { href: "/studio/a", requiresFeature: "x" },
      { href: "/studio/b", saasOnly: true },
      { href: "/studio/c" },
      { href: "/studio/d", rolesAllowed: [...admin] },
    ];
    expect(subTabRedirect(gated, "/studio/d", "member")).toBe("/studio/c");
  });
});
