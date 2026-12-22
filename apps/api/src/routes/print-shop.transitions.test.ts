import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A refused order action reaches the studio with its stable code, so the
 * interface can say what happened in the user's language.
 */
const transitionOrder = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: { printOrder: { findFirst: vi.fn().mockResolvedValue({ id: "o1" }) } },
}));
vi.mock("../services/feature-flags.js", () => ({
  isFeatureEnabled: vi.fn().mockResolvedValue(true),
}));
vi.mock("../services/print/stripe-connect.js", () => ({}));
vi.mock("../services/zip.js", () => ({ requestZipDownload: vi.fn() }));
vi.mock("../services/storage.js", () => ({ presignGet: vi.fn() }));
vi.mock("../services/audit.js", () => ({ logEvent }));
vi.mock("../services/print/orders.js", () => ({
  transitionOrder,
  COLLECT_PAYMENT_METHODS: ["cash"],
}));

import { PrintOrderError } from "../services/print/order-error.js";
import { registerPrintShopRoutes } from "./print-shop.js";

async function post(payload: object) {
  const app = Fastify();
  app.addHook("onRequest", async (req) => {
    (req as unknown as { session: unknown }).session = {
      user: { id: "u1", tenantId: "t1", role: "owner", email: "o@example.com" },
    };
  });
  await registerPrintShopRoutes(app);
  return app.inject({
    method: "POST",
    url: "/print-shop/orders/o1/transitions",
    payload,
  });
}

beforeEach(() => {
  transitionOrder.mockReset();
  logEvent.mockReset();
});

describe("POST /print-shop/orders/:id/transitions", () => {
  it("answers a failed refund with its code and logs no refund", async () => {
    transitionOrder.mockRejectedValue(new PrintOrderError("refund_failed", "x"));
    const res = await post({ type: "refund" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("refund_failed");
    expect(logEvent).not.toHaveBeenCalled();
  });

  it("passes on that the refund was made outside Lumio", async () => {
    const res = await post({ type: "refund", external: true, reason: "bank" });
    expect(res.statusCode).toBe(200);
    expect(transitionOrder).toHaveBeenCalledWith(
      "o1",
      expect.objectContaining({ type: "refund", external: true, reason: "bank" })
    );
  });
});
