import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The studio's order view must not carry the hash of the buyer's
 * confirmation token (#134): it is a secret, and the studio has no use for it.
 */

const printOrderFindFirst = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: { printOrder: { findFirst: printOrderFindFirst } },
}));
vi.mock("../services/feature-flags.js", () => ({
  isFeatureEnabled: vi.fn().mockResolvedValue(true),
}));
vi.mock("../services/print/shop.js", () => ({
  getInvoiceSettings: vi.fn().mockResolvedValue({ vatNumber: { label: "VAT" } }),
  getTenantPrintConfig: vi.fn(),
  upsertTenantPrintConfig: vi.fn(),
  listAvailableProvidersForTenant: vi.fn(),
  listTenantProviders: vi.fn(),
  setTenantProvider: vi.fn(),
  deleteTenantProvider: vi.fn(),
}));
vi.mock("../services/print/invoice-settings.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  taxIdLabel: () => "Tax ID",
  eAddressLabel: () => "E-address",
}));
vi.mock("../services/print/stripe-connect.js", () => ({}));
vi.mock("../services/zip.js", () => ({ requestZipDownload: vi.fn() }));
vi.mock("../services/storage.js", () => ({ presignGet: vi.fn().mockResolvedValue("u") }));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/print/orders.js", () => ({
  transitionOrder: vi.fn(),
  COLLECT_PAYMENT_METHODS: [],
}));

import { registerPrintShopRoutes } from "./print-shop.js";

async function buildApp() {
  const app = Fastify();
  app.addHook("onRequest", async (req) => {
    (req as unknown as { session: unknown }).session = {
      user: { id: "u1", tenantId: "t1", role: "owner", email: "o@example.com" },
    };
  });
  await registerPrintShopRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  printOrderFindFirst.mockReset().mockResolvedValue({
    id: "o1",
    orderNumber: "LP-20261221-AAAA",
    confirmationTokenHash: "a".repeat(64),
    guestName: "Erika",
    items: [
      {
        id: "i1",
        file: { id: "f1", originalFilename: "a.jpg", renditions: [] },
      },
    ],
  });
});

describe("GET /print-shop/orders/:id", () => {
  it("does not return the confirmation token hash", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/print-shop/orders/o1" });
    expect(res.statusCode).toBe(200);
    expect(res.json().order.orderNumber).toBe("LP-20261221-AAAA");
    expect(res.json().order).not.toHaveProperty("confirmationTokenHash");
    expect(res.body).not.toContain("a".repeat(64));
  });
});
