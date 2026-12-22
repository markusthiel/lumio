import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The countries of a shipping method decide where it delivers, and an empty
 *  list means everywhere. A typo must not be saved, or dropped silently. */

const create = vi.hoisted(() => vi.fn());
const update = vi.hoisted(() => vi.fn());
vi.mock("../db.js", () => ({
  prisma: {
    shippingMethod: {
      create,
      update,
      findFirst: vi.fn().mockResolvedValue({ id: "s1" }),
    },
  },
}));
vi.mock("../services/feature-flags.js", () => ({
  isFeatureEnabled: vi.fn().mockResolvedValue(true),
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));

import { registerPrintShopRoutes } from "./print-shop.js";

async function send(method: "POST" | "PUT", payload: object) {
  const app = Fastify();
  app.decorateRequest("session", null);
  app.addHook("onRequest", async (req) => {
    req.session = { user: { id: "u1", tenantId: "t1", email: "o@x.test", role: "owner" } } as never;
  });
  await registerPrintShopRoutes(app);
  const url = `/print-shop/shipping-methods${method === "PUT" ? "/s1" : ""}`;
  return app.inject({ method, url, payload });
}
const base = { providerKey: "manual_self_print", name: "DHL", priceCents: 500 };

beforeEach(() => {
  create.mockReset().mockImplementation(async ({ data }) => data);
  update.mockReset().mockImplementation(async ({ data }) => data);
});

describe.each(["POST", "PUT"] as const)("%s shipping method", (method) => {
  const saved = () => (method === "POST" ? create : update).mock.calls[0]?.[0].data;

  it.each([[["EU"]], [["DE", "UK"]], [["Germany"]]])("refuses %j", async (countries) => {
    const res = await send(method, { ...base, countries });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("unknown_country");
    expect(saved()).toBeUndefined();
  });

  it("saves known codes in capitals, and an empty list", async () => {
    expect((await send(method, { ...base, countries: ["de", " At "] })).statusCode).toBe(200);
    expect(saved().countries).toEqual(["DE", "AT"]);
    expect((await send(method, { ...base, countries: [] })).statusCode).toBe(200);
  });
});
