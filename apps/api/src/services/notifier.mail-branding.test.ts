import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The mail logo links to GET /public/email-logo/:tenantId, which only serves
 * an e-mail logo key under the tenant's own prefix. For any other stored
 * value the mail must not carry the link, or it shows a broken image.
 */

const tenantFindUnique = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({ prisma: { tenant: { findUnique: tenantFindUnique } } }));
vi.mock("../config.js", () => ({ config: { PUBLIC_URL: "https://lumio.example" } }));
vi.mock("../logger.js", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { tenantMailBranding } from "./notifier.js";

const T = "11111111-2222-4333-8444-555555555555";

function tenant(emailLogoKey: string | null) {
  return {
    id: T,
    displayName: "Studio",
    name: "studio",
    emailLogoKey,
    studioAccentColor: null,
    loginAccentColor: null,
    loginLayout: null,
    mailLogoPosition: null,
    mailHeaderStyle: null,
  };
}

beforeEach(() => {
  tenantFindUnique.mockReset();
});

describe("tenantMailBranding logo", () => {
  it("links the tenant's own e-mail logo key", async () => {
    tenantFindUnique.mockResolvedValue(tenant(`t/${T}/appearance/emailLogo-abc.png`));
    const b = await tenantMailBranding(T);
    expect(b?.logoUrl).toBe(`https://lumio.example/api/v1/public/email-logo/${T}`);
  });

  for (const [label, value] of [
    ["a stored URL", "https://evil.example/logo.png"],
    ["another tenant's key", "t/99999999-2222-4333-8444-555555555555/appearance/emailLogo.png"],
    ["nothing", null],
  ] as const) {
    it(`emits no logo for ${label}`, async () => {
      tenantFindUnique.mockResolvedValue(tenant(value));
      const b = await tenantMailBranding(T);
      expect(b).toBeDefined();
      expect(b?.logoUrl).toBeNull();
    });
  }
});
