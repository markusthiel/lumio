import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which writes a read-only studio and a studio with a pending deletion may
 * still do. Requesting and cancelling the deletion must work while the
 * studio is read-only, otherwise an owner whose subscription ended during
 * the grace period could no longer keep the studio. Paying for a studio
 * that is about to be deleted must not be possible.
 */

const TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const m = vi.hoisted(() => ({ tenant: vi.fn(), sub: vi.fn() }));

vi.mock("../db.js", () => ({
  prisma: {
    tenant: { findUnique: m.tenant },
    billingSubscription: { findUnique: m.sub },
  },
}));
vi.mock("../config.js", () => ({ config: { BILLING_ENABLED: true } }));

import { registerReadOnlyEnforcement } from "./read-only.js";

const app = Fastify();

async function post(url: string) {
  const res = await app.inject({ method: "POST", url: `/api/v1${url}` });
  return res.statusCode === 200 ? "ok" : (res.json().error as string);
}

app.decorateRequest("tenantId", "");
app.addHook("onRequest", async (req) => {
  (req as { tenantId: string }).tenantId = TENANT;
});
registerReadOnlyEnforcement(app);
for (const url of [
  "/account/delete-request",
  "/account/delete-request/cancel",
  "/account/delete-request-x",
  "/account/dpa",
  "/auth/logout",
  "/billing/portal",
  "/billing/subscription",
  "/billing/subscription/end-trial",
  "/billing/subscription/reactivate",
  "/galleries",
  "/c/:slug",
]) {
  app.post(`/api/v1${url}`, async () => ({ ok: true }));
}

function studio(status: string, readOnlySince: Date | null) {
  m.tenant.mockResolvedValue({
    status,
    selfDeletionScheduledFor: status === "pending_deletion" ? new Date() : null,
  });
  m.sub.mockResolvedValue({ status: "canceled", readOnlySince });
}

beforeEach(() => {
  m.tenant.mockReset();
  m.sub.mockReset();
});
afterEach(() => vi.clearAllMocks());

describe("read-only studio", () => {
  beforeEach(() => studio("active", new Date()));

  it("may request its deletion", async () => {
    expect(await post("/account/delete-request")).toBe("ok");
  });

  it("may still buy a plan", async () => {
    expect(await post("/billing/subscription")).toBe("ok");
  });

  it.each(["/galleries", "/account/delete-request-x", "/account/dpa"])(
    "may not write to %s",
    async (url) => {
      expect(await post(url)).toBe("read_only");
    }
  );
});

describe("studio with a pending deletion", () => {
  it.each([null, new Date()])(
    "may cancel the deletion (read-only since: %s)",
    async (readOnlySince) => {
      studio("pending_deletion", readOnlySince);
      expect(await post("/account/delete-request/cancel")).toBe("ok");
    }
  );

  // The router decodes the path, so the rules must not look at the raw URL.
  it.each([
    "/billing/subscription",
    "/billing/subscription/end-trial",
    "/billing/subscription/reactivate",
    "/billing/%73ubscription",
    "/billing/%73ubscription/end-trial",
    "/%62illing/subscription?x=1",
  ])(
    "may not start paying again through %s",
    async (url) => {
      studio("pending_deletion", null);
      expect(await post(url)).toBe("pending_deletion");
    }
  );

  it("may open the Stripe portal for invoices, and sign out", async () => {
    studio("pending_deletion", null);
    expect(await post("/billing/portal")).toBe("ok");
    expect(await post("/auth/logout")).toBe("ok");
  });

  it("may cancel the deletion however the path is written", async () => {
    studio("pending_deletion", null);
    expect(await post("/account/delete-request/%63ancel?x=1")).toBe("ok");
  });

  it("may not write anything else", async () => {
    studio("pending_deletion", null);
    expect(await post("/galleries")).toBe("pending_deletion");
  });
});
