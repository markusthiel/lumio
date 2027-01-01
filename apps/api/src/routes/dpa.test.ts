import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ config: {} as Record<string, unknown>, create: vi.fn() }));
vi.mock("../config.js", () => ({ config: m.config }));
vi.mock("../db.js", () => ({
  prisma: {
    tenant: {
      findUnique: async () => ({
        legalName: "Foto GmbH",
        legalStreet: "Weg 1",
        legalPostalCode: "12345",
        legalCity: "Ort",
      }),
    },
    dpaAcceptance: { findFirst: async () => null, create: m.create },
  },
}));

import { registerDpaRoutes } from "./dpa.js";

const app = Fastify();
app.decorateRequest("requireAuth", function () {
  return { user: { id: "u1", role: "owner", name: "Owner" } };
} as never);
app.decorateRequest("tenantId", "t1");
await registerDpaRoutes(app);

const document = () => app.inject({ url: "/dpa/document" });
const accept = () => app.inject({ method: "POST", url: "/dpa/accept" });

beforeEach(() => {
  m.create.mockReset().mockResolvedValue({ version: "1" });
  Object.assign(m.config, {
    DPA_PROCESSOR_NAME: "Example Ltd <1>",
    DPA_PROCESSOR_ADDRESS: "Example Street 1",
    LUMIO_DOMAIN_BASE: "example.com",
    PUBLIC_URL: "https://studio.example.org",
  });
});

describe("data processing agreement", () => {
  it("names the operator from the configuration", async () => {
    const { body } = await document();
    expect(body).toContain("Example Ltd &lt;1&gt;, Example Street 1");
    expect(body).toContain("<strong>example.com</strong>");
  });

  it("names the public host without a base domain", async () => {
    m.config.LUMIO_DOMAIN_BASE = "";
    expect((await document()).body).toContain("<strong>studio.example.org</strong>");
  });

  it.each(["DPA_PROCESSOR_NAME", "DPA_PROCESSOR_ADDRESS"])(
    "cannot be opened or confirmed without %s",
    async (key) => {
      m.config[key] = "";
      for (const res of [await document(), await accept()]) {
        expect(res.statusCode).toBe(503);
        expect(res.json().error).toBe("dpa_not_configured");
      }
      expect(m.create).not.toHaveBeenCalled();
    }
  );
});
